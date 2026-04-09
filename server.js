require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const swaggerUi = require('swagger-ui-express');
const YAML = require('yamljs');
const postgres = require('postgres');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'supersecretkey';

// ========== Connexion à Supabase (PostgreSQL) ==========
const sql = postgres(process.env.DATABASE_URL, {
  ssl: 'require',
});

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// ========== Données statiques (coefficients, matériaux) ==========
const materiaux = JSON.parse(fs.readFileSync('./data/materiaux.json', 'utf8'));
const coefficients = JSON.parse(fs.readFileSync('./data/coefficients.json', 'utf8'));

// ========== Coefficients avancés (inchangés) ==========
const coefficientsMateriaux = {
  bois: { temps_mult: 1.0, perte_defaut: 5 },
  aluminium: { temps_mult: 1.2, perte_defaut: 6 },
  pvc: { temps_mult: 0.9, perte_defaut: 5 },
  fer: { temps_mult: 1.5, perte_defaut: 7 }
};

const coefficientsAccessoires = {
  charnieres: 0.3,
  poignee: 0.2,
  serrure: 0.5,
  systeme_coulissant: 0.8,
  cadre_supplementaire: 0.05
};

const coefficientsTypePorte = {
  simple: 1.0,
  double: 1.4,
  coulissante: 1.6,
  blindee: 2.0
};

const coefficientsVitrage = {
  simple: 1.0,
  double: 1.3,
  securise: 1.5
};

// ========== Fonctions métier (inchangées) ==========
function calculerSurfaceAvance(forme, hauteur, largeur, diametre = null) {
  switch (forme) {
    case 'rectangle': return hauteur * largeur;
    case 'carre': return hauteur * hauteur;
    case 'cercle':
      const r = (diametre || largeur) / 2;
      return Math.PI * r * r;
    case 'triangle': return (largeur * hauteur) / 2;
    default: return hauteur * largeur;
  }
}

function calculerPerimetre(forme, hauteur, largeur) {
  switch (forme) {
    case 'rectangle': return 2 * (hauteur + largeur);
    case 'carre': return 4 * hauteur;
    case 'cercle': return Math.PI * (largeur || hauteur);
    case 'triangle': return hauteur + largeur + Math.sqrt(hauteur * hauteur + largeur * largeur);
    default: return 2 * (hauteur + largeur);
  }
}

function getWasteRate(material, typeOuverture, userTauxPerte) {
  if (userTauxPerte !== undefined && userTauxPerte !== null) return userTauxPerte;
  const mat = coefficientsMateriaux[material];
  if (mat) return mat.perte_defaut;
  return typeOuverture === 'porte' ? 5 : 7;
}

function calculerTempsFabricationAvance(params) {
  const {
    surfaceUnitaire,
    quantite,
    material,
    accessories,
    typePorte,
    typeVitrage,
    epaisseurPanneau = 0,
    nb_ouvriers = 1
  } = params;

  const coeffMateriau = coefficientsMateriaux[material]?.temps_mult || 1.0;
  const coeffType = (typePorte && coefficientsTypePorte[typePorte]) || 1.0;
  const coeffVitrage = (typeVitrage && coefficientsVitrage[typeVitrage]) || 1.0;

  let tempsAccessoires = 0;
  if (accessories && Array.isArray(accessories)) {
    for (const acc of accessories) {
      const coeff = coefficientsAccessoires[acc.type] || 0;
      let qty = acc.quantite || 1;
      if (acc.type === 'cadre_supplementaire' && acc.longueur) {
        tempsAccessoires += coeff * acc.longueur;
      } else {
        tempsAccessoires += coeff * qty;
      }
    }
  }

  const tempsBase = 2.0;
  const tempsParM2 = 1.2;
  const tempsSupplementaire = (surfaceUnitaire * tempsParM2) * coeffMateriau * coeffType * coeffVitrage;
  const tempsAvecEpaisseur = epaisseurPanneau > 0 ? tempsSupplementaire * (1 + epaisseurPanneau / 100) : tempsSupplementaire;

  const tempsUnitaire = tempsBase + tempsAvecEpaisseur + tempsAccessoires;
  const tempsTotal = (tempsUnitaire * quantite) / nb_ouvriers;
  return parseFloat(tempsTotal.toFixed(2));
}

function calculerQuantitesAvance(body) {
  const {
    type, forme, hauteur, largeur, diametre, quantite,
    material, accessories, typePorte, typeVitrage, epaisseurPanneau,
    taux_perte, nb_ouvriers = 1
  } = body;

  const surfaceUnitaire = calculerSurfaceAvance(forme, hauteur, largeur, diametre);
  const perimetre = calculerPerimetre(forme, hauteur, largeur);
  const tauxPerteReel = getWasteRate(material, type, taux_perte);
  const surfaceAvecPerte = surfaceUnitaire * (1 + tauxPerteReel / 100);
  const surfaceTotale = surfaceAvecPerte * quantite;

  const tempsFabrication = calculerTempsFabricationAvance({
    surfaceUnitaire,
    quantite,
    material,
    accessories,
    typePorte: type === 'porte' ? typePorte : null,
    typeVitrage: type === 'fenetre' ? typeVitrage : null,
    epaisseurPanneau,
    nb_ouvriers
  });

  const result = {
    type_ouverture: type === 'porte' ? 'Porte' : 'Fenêtre',
    forme,
    hauteur_m: hauteur,
    largeur_m: largeur,
    diametre_m: diametre || null,
    quantite,
    material: material || 'non spécifié',
    surface_unitaire_m2: parseFloat(surfaceUnitaire.toFixed(2)),
    perimetre_m: parseFloat(perimetre.toFixed(2)),
    taux_perte_applique: tauxPerteReel,
    surface_totale_m2: parseFloat(surfaceTotale.toFixed(2)),
    temps_fabrication_heures: tempsFabrication,
    nb_ouvriers: nb_ouvriers,
    details_temps: {
      temps_base: 2.0,
      temps_par_m2: parseFloat((surfaceUnitaire * 1.2).toFixed(2)),
      temps_accessoires: parseFloat((tempsFabrication * nb_ouvriers / quantite - 2.0 - surfaceUnitaire * 1.2).toFixed(2))
    }
  };

  if (type === 'porte' && typePorte) result.type_porte = typePorte;
  if (type === 'fenetre' && typeVitrage) result.type_vitrage = typeVitrage;
  if (accessoires && accessoires.length > 0) {
    result.accessoires = accessories.map(a => ({
      type: a.type,
      quantite: a.quantite || 1,
      longueur: a.longueur || null
    }));
  }
  if (epaisseurPanneau) result.epaisseur_panneau_mm = epaisseurPanneau;

  return result;
}

// ========== Validation et utilitaires ==========
const VALID_MATERIALS = ['bois', 'aluminium', 'pvc', 'fer'];
const VALID_PORTE_TYPES = ['simple', 'double', 'coulissante', 'blindee'];
const VALID_VITRAGE_TYPES = ['simple', 'double', 'securise'];
const MIN_DIMENSION = 0.1;
const MAX_WASTE = 100;
const MIN_WASTE = 0;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function convertirEnMetres(valeur, unite) {
  switch (unite) {
    case 'cm': return valeur / 100;
    case 'mm': return valeur / 1000;
    default: return valeur;
  }
}

function validerDimensions(hauteur, largeur, typeOuverture) {
  const max = typeOuverture === 'porte' ? 5.0 : 3.0;
  if (hauteur < MIN_DIMENSION || hauteur > max) {
    throw new Error(`Hauteur doit être entre ${MIN_DIMENSION} et ${max} mètres (reçu: ${hauteur})`);
  }
  if (largeur < MIN_DIMENSION || largeur > max) {
    throw new Error(`Largeur doit être entre ${MIN_DIMENSION} et ${max} mètres (reçu: ${largeur})`);
  }
  return true;
}

// Idempotency cache (gardé en JSON pour simplicité)
function nettoyerCacheResultats() {
  try {
    const results = JSON.parse(fs.readFileSync('./data/results.json', 'utf8'));
    const now = Date.now();
    const filtered = results.results.filter(r => {
      const age = now - new Date(r.createdAt).getTime();
      return age < CACHE_TTL_MS;
    });
    if (filtered.length !== results.results.length) {
      results.results = filtered;
      fs.writeFileSync('./data/results.json', JSON.stringify(results, null, 2));
    }
  } catch (err) {}
}

const logDir = path.join(__dirname, 'logs');
if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'calculs.log');
function logToFile(message) {
  const timestamp = new Date().toISOString();
  fs.appendFileSync(logFile, `[${timestamp}] ${message}\n`);
}

// ========== Routes publiques (avec Supabase) ==========
app.post('/api/v1/auth/register', async (req, res) => {
  const { nom, email, motDePasse } = req.body;
  if (!nom || !email || !motDePasse) return res.status(400).json({ success: false, error: { message: 'Champs requis' } });
  try {
    const existing = await sql`SELECT * FROM users WHERE email = ${email}`;
    if (existing.length > 0) return res.status(400).json({ success: false, error: { message: 'Email déjà utilisé' } });
    const hashedPassword = await bcrypt.hash(motDePasse, 10);
    const newUser = await sql`
      INSERT INTO users (name, email, password, role) 
      VALUES (${nom}, ${email}, ${hashedPassword}, 'CLIENT') 
      RETURNING id, name, email, role
    `;
    res.status(201).json({ success: true, data: { id: newUser[0].id, nom: newUser[0].name, email: newUser[0].email, role: newUser[0].role } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: { message: 'Erreur interne du serveur' } });
  }
});

app.post('/api/v1/auth/login', async (req, res) => {
  const { email, motDePasse } = req.body;
  try {
    const users = await sql`SELECT * FROM users WHERE email = ${email}`;
    if (users.length === 0) return res.status(401).json({ success: false, error: { message: 'Identifiants invalides' } });
    const user = users[0];
    const valid = await bcrypt.compare(motDePasse, user.password);
    if (!valid) return res.status(401).json({ success: false, error: { message: 'Identifiants invalides' } });
    const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '24h' });
    res.json({ success: true, data: { token, user: { id: user.id, nom: user.name, email: user.email, role: user.role } } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: { message: 'Erreur interne du serveur' } });
  }
});

app.get('/api/v1/sante', (req, res) => {
  res.json({ success: true, data: { status: 'OK', version: '3.0.0' } });
});

app.get('/api/v1/materiaux', (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 5;
  const start = (page - 1) * limit;
  const end = start + limit;
  const paginated = materiaux.materiaux.slice(start, end);
  const total = materiaux.materiaux.length;
  res.json({
    success: true,
    trace_id: uuidv4(),
    timestamp: new Date().toISOString(),
    data: {
      donnees: paginated,
      pagination: {
        page, par_page: limit, total,
        total_pages: Math.ceil(total / limit),
        suivant: page < Math.ceil(total / limit),
        precedent: page > 1
      }
    }
  });
});

app.get('/api/v1/coefficients', (req, res) => {
  res.json({ success: true, trace_id: uuidv4(), timestamp: new Date().toISOString(), data: coefficients });
});

// ========== Middleware d'authentification ==========
const auth = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: { message: 'Token manquant ou invalide' } });
  }
  const token = authHeader.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ success: false, error: { message: 'Token expiré ou invalide' } });
  }
};

// ========== Routes protégées avec Supabase ==========
app.get('/api/v1/projets', auth, async (req, res) => {
  try {
    const projects = await sql`
      SELECT project_id as id, name, description, status, created_at 
      FROM projects 
      WHERE user_id = ${req.user.id}
      ORDER BY created_at DESC
    `;
    res.json({ success: true, data: projects });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

app.post('/api/v1/projets', auth, async (req, res) => {
  const { nom, description } = req.body;
  if (!nom) return res.status(400).json({ success: false, error: { message: 'Nom requis' } });
  try {
    const newProject = await sql`
      INSERT INTO projects (user_id, name, description) 
      VALUES (${req.user.id}, ${nom}, ${description || ''}) 
      RETURNING project_id as id, name, description, created_at
    `;
    res.status(201).json({ success: true, data: newProject[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

app.put('/api/v1/projets/:id', auth, async (req, res) => {
  const { nom, description } = req.body;
  try {
    const updated = await sql`
      UPDATE projects 
      SET name = ${nom}, description = ${description || ''}, updated_at = NOW()
      WHERE project_id = ${req.params.id} AND user_id = ${req.user.id}
      RETURNING project_id as id, name, description, created_at
    `;
    if (updated.length === 0) return res.status(404).json({ success: false, error: { message: 'Projet non trouvé' } });
    res.json({ success: true, data: updated[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

// Route DELETE a été supprimée sur demande

app.post('/api/v1/projets/:projectId/inputs', auth, async (req, res) => {
  const { projectId } = req.params;
  try {
    // Vérifier que le projet appartient à l'utilisateur
    const project = await sql`SELECT * FROM projects WHERE project_id = ${projectId} AND user_id = ${req.user.id}`;
    if (project.length === 0) return res.status(404).json({ success: false, error: { message: 'Projet non trouvé' } });
    
    // Déterminer category_id (pour porte ou fenêtre). Ici on utilise un slug simple.
    const categorySlug = req.body.type === 'porte' ? 'porte' : 'fenetre';
    const cat = await sql`SELECT category_id FROM categories WHERE slug = ${categorySlug}`;
    let categoryId = null;
    if (cat.length > 0) categoryId = cat[0].category_id;
    
    const newInput = await sql`
      INSERT INTO project_details (project_id, category_id, values) 
      VALUES (${projectId}, ${categoryId}, ${req.body}) 
      RETURNING id, created_at
    `;
    res.status(201).json({ success: true, data: { id: newInput[0].id, projectId, valeurs: req.body, createdAt: newInput[0].created_at } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

// ========== Calcul avancé (idempotent) ==========
app.post('/api/v1/calculer', auth, async (req, res) => {
  const idempotencyKey = req.headers['idempotency-key'];
  
  if (Math.random() < 0.01) nettoyerCacheResultats();
  
  if (idempotencyKey) {
    try {
      const results = JSON.parse(fs.readFileSync('./data/results.json', 'utf8'));
      const existing = results.results.find(r => r.idempotencyKey === idempotencyKey);
      if (existing) {
        logToFile(`Idempotency hit: ${idempotencyKey}`);
        return res.json({ success: true, data: existing.resultat, fromCache: true });
      }
    } catch (err) {}
  }
  
  try {
    let items = [];
    const isBatch = Array.isArray(req.body);
    if (isBatch) items = req.body;
    else items = [req.body];
    
    const resultsArray = [];
    
    for (let idx = 0; idx < items.length; idx++) {
      const body = items[idx];
      const {
        type, forme, hauteur, largeur, quantite = 1,
        material, accessories, typePorte, typeVitrage, epaisseurPanneau,
        taux_perte, unite = 'm', nb_ouvriers = 1, optimiser_decoupe = false, longueur_barre
      } = body;
      
      // Validations
      if (!type || !forme || hauteur === undefined || largeur === undefined) {
        throw new Error(`Item ${idx}: type, forme, hauteur, largeur sont requis`);
      }
      if (type !== 'porte' && type !== 'fenetre') throw new Error(`Item ${idx}: type doit être 'porte' ou 'fenetre'`);
      if (!VALID_MATERIALS.includes(material)) throw new Error(`Item ${idx}: material doit être ${VALID_MATERIALS.join(', ')}`);
      if (type === 'porte' && typePorte && !VALID_PORTE_TYPES.includes(typePorte)) throw new Error(`Item ${idx}: typePorte invalide`);
      if (type === 'fenetre' && typeVitrage && !VALID_VITRAGE_TYPES.includes(typeVitrage)) throw new Error(`Item ${idx}: typeVitrage invalide`);
      if (taux_perte !== undefined && (taux_perte < MIN_WASTE || taux_perte > MAX_WASTE)) throw new Error(`Item ${idx}: taux_perte entre ${MIN_WASTE} et ${MAX_WASTE}`);
      
      const hauteurM = convertirEnMetres(hauteur, unite);
      const largeurM = convertirEnMetres(largeur, unite);
      validerDimensions(hauteurM, largeurM, type);
      
      const params = { type, forme, hauteur: hauteurM, largeur: largeurM, quantite, material, accessories, typePorte, typeVitrage, epaisseurPanneau, taux_perte, nb_ouvriers };
      let resultat = calculerQuantitesAvance(params);
      
      if (optimiser_decoupe && longueur_barre && type === 'porte') {
        const pieces = [{ longueur: resultat.perimetre_m, quantite: quantite }];
        const optResult = optimiserDecoupe(longueur_barre, pieces);
        resultat.optimisation_decoupe = optResult;
      }
      
      resultsArray.push(resultat);
    }
    
    const finalResult = isBatch ? resultsArray : resultsArray[0];
    
    if (idempotencyKey) {
      try {
        let results = { results: [] };
        if (fs.existsSync('./data/results.json')) results = JSON.parse(fs.readFileSync('./data/results.json', 'utf8'));
        const newResult = { id: uuidv4(), userId: req.user.id, resultat: finalResult, idempotencyKey, createdAt: new Date().toISOString() };
        results.results.push(newResult);
        fs.writeFileSync('./data/results.json', JSON.stringify(results, null, 2));
        logToFile(`Nouveau calcul enregistré: ${idempotencyKey}`);
      } catch (err) { console.error("Erreur sauvegarde idempotence", err); }
    }
    
    res.status(201).json({ success: true, trace_id: uuidv4(), timestamp: new Date().toISOString(), data: finalResult });
  } catch (err) {
    logToFile(`Erreur: ${err.message}`);
    res.status(400).json({ success: false, error: { message: err.message } });
  }
});

// ========== Optimisation de découpe ==========
function optimiserDecoupe(barreLength, pieces, epaisseur = 0) {
  const liste = [];
  pieces.forEach(p => {
    for (let i = 0; i < p.quantite; i++) liste.push(p.longueur);
  });
  liste.sort((a, b) => b - a);
  const barres = [];
  for (const piece of liste) {
    let placed = false;
    for (const barre of barres) {
      if (barre.restant >= piece) {
        barre.restant -= piece;
        barre.pieces.push(piece);
        placed = true;
        break;
      }
    }
    if (!placed) {
      barres.push({ restant: barreLength - piece, pieces: [piece] });
    }
  }
  const totalDemande = liste.reduce((a, b) => a + b, 0);
  const totalBarresLength = barres.length * barreLength;
  const perteTotale = totalBarresLength - totalDemande;
  const tauxPerte = (perteTotale / totalBarresLength) * 100;
  return {
    barres_necessaires: barres.length,
    longueur_barre: barreLength,
    epaisseur: epaisseur,
    total_demande_m: parseFloat(totalDemande.toFixed(2)),
    total_materiel_m: parseFloat(totalBarresLength.toFixed(2)),
    perte_totale_m: parseFloat(perteTotale.toFixed(2)),
    taux_perte_optimal: parseFloat(tauxPerte.toFixed(2)),
    details: barres.map((barre, idx) => ({
      barre_no: idx + 1,
      pieces: barre.pieces,
      reste: parseFloat(barre.restant.toFixed(2))
    }))
  };
}

app.post('/api/v1/optimiser-decoupe', (req, res) => {
  try {
    const { longueur_barre, pieces, epaisseur } = req.body;
    if (!longueur_barre || !pieces || !Array.isArray(pieces)) {
      return res.status(400).json({ success: false, error: { message: "longueur_barre et pieces (tableau) requis" } });
    }
    const result = optimiserDecoupe(longueur_barre, pieces, epaisseur || 0);
    res.status(200).json({ success: true, trace_id: uuidv4(), timestamp: new Date().toISOString(), data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

// ========== Swagger UI ==========
const swaggerDocument = YAML.load('./swagger.yaml');
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// ========== Frontend ==========
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ========== Start server ==========
app.listen(PORT, () => {
  console.log(`✅ Serveur pro démarré sur http://localhost:${PORT}`);
  console.log(`📘 Swagger: http://localhost:${PORT}/api-docs`);
});