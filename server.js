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
const math = require('mathjs');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'supersecretkey';
const REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || 'refresh_secret_key';
const ACCESS_TOKEN_EXPIRY = '24h';
const REFRESH_TOKEN_EXPIRY_DAYS = 7;

// ========== Connexion à Supabase ==========
const sql = postgres(process.env.DATABASE_URL, { ssl: 'require' });

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// ========== Données statiques (gardées pour compatibilité) ==========
const materiaux = JSON.parse(fs.readFileSync('./data/materiaux.json', 'utf8'));
const coefficients = JSON.parse(fs.readFileSync('./data/coefficients.json', 'utf8'));

// ========== Coefficients qui restent statiques (accessoires, options, isolation) ==========
const coefficientsAccessoiresDetail = {
  charnieres: 0.3,
  poignee_simple: 0.2,
  poignee_luxe: 0.4,
  poignee_moderne: 0.3,
  serrure_simple: 0.5,
  serrure_securite: 0.8,
  verrou_secondaire: 0.3,
  cylindre_haut_securite: 0.6,
  systeme_coulissant: 0.8,
  rail_simple: 0.5,
  rail_double: 0.9,
  ralentisseur: 0.4,
  ralentisseur_cache: 0.6,
  cadre_supplementaire: 0.05
};

const optionsSpeciales = {
  traitement_anti_rouille: 0.5,
  finition_decorative: 0.7,
  isolation_acoustique: 1.0,
  installation_incluse: 1.2
};

const coefficientsIsolation = {
  joint: 0.2,
  silicone: 0.3,
  mousse: 0.4
};

// ========== Conversion d'unités ==========
function convertirEnMetres(valeur, unite) {
  switch (unite) {
    case 'cm': return valeur / 100;
    case 'mm': return valeur / 1000;
    default: return valeur;
  }
}

function convertirSurface(valeurM2, uniteCible) {
  if (uniteCible === 'm²') return valeurM2;
  if (uniteCible === 'cm²') return valeurM2 * 10000;
  return valeurM2;
}

// ========== Fonctions métier ==========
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

// ========== Fonctions dynamiques (base de données) ==========
async function getCoefficient(categorySlug, nameEn, defaultValue = 1.0) {
  try {
    const result = await sql`
      SELECT c.value 
      FROM coefficients c
      JOIN categories cat ON c.category_id = cat.category_id
      WHERE cat.slug = ${categorySlug} AND c.name_en = ${nameEn}
      LIMIT 1
    `;
    return result.length ? result[0].value : defaultValue;
  } catch (err) {
    console.error("Erreur getCoefficient:", err);
    return defaultValue;
  }
}

async function getFormulaByCategory(categorySlug) {
  try {
    const result = await sql`
      SELECT f.*, u.symbol as output_unit_symbol
      FROM formulas f
      JOIN categories cat ON f.category_id = cat.category_id
      LEFT JOIN units u ON f.output_unit_id = u.unit_id
      WHERE cat.slug = ${categorySlug}
      LIMIT 1
    `;
    return result[0] || null;
  } catch (err) {
    console.error("Erreur getFormulaByCategory:", err);
    return null;
  }
}

function evaluateExpression(expression, variables) {
  try {
    const compiled = math.compile(expression);
    return compiled.evaluate(variables);
  } catch (err) {
    throw new Error(`Erreur dans l'expression: ${expression} - ${err.message}`);
  }
}

// Fonction getWasteRate (statique pour l'instant)
function getWasteRate(material, typeOuverture) {
  const mat = {
    bois: 5, aluminium: 6, pvc: 5, fer: 7
  }[material];
  if (mat) return mat;
  return typeOuverture === 'porte' ? 5 : 7;
}

// Calcul du temps de fabrication (async)
async function calculerTempsFabricationAvance(params) {
  const {
    surfaceUnitaireM2,
    quantite,
    coeffMateriau,
    coeffType,
    coeffVitrage,
    accessoriesDetail,
    epaisseurPanneau = 0,
    nb_ouvriers = 1,
    optionsSpecialesList = [],
    isolationList = []
  } = params;

  let tempsAccessoires = 0;
  if (accessoriesDetail && Array.isArray(accessoriesDetail)) {
    for (const acc of accessoriesDetail) {
      const coeff = coefficientsAccessoiresDetail[acc.type] || 0;
      let qty = acc.quantite || 1;
      if (acc.type === 'cadre_supplementaire' && acc.longueur) {
        tempsAccessoires += coeff * acc.longueur;
      } else {
        tempsAccessoires += coeff * qty;
      }
    }
  }

  let tempsOptions = 0;
  if (optionsSpecialesList && Array.isArray(optionsSpecialesList)) {
    for (const opt of optionsSpecialesList) {
      tempsOptions += optionsSpeciales[opt] || 0;
    }
  }

  let tempsIsolation = 0;
  if (isolationList && Array.isArray(isolationList)) {
    for (const iso of isolationList) {
      tempsIsolation += coefficientsIsolation[iso] || 0;
    }
  }

  const tempsBase = 2.0;
  const tempsParM2 = 1.2;
  const tempsSupplementaire = (surfaceUnitaireM2 * tempsParM2) * coeffMateriau * coeffType * coeffVitrage;
  const tempsAvecEpaisseur = epaisseurPanneau > 0 ? tempsSupplementaire * (1 + epaisseurPanneau / 100) : tempsSupplementaire;

  const tempsUnitaire = tempsBase + tempsAvecEpaisseur + tempsAccessoires + tempsOptions + tempsIsolation;
  const tempsTotal = (tempsUnitaire * quantite) / nb_ouvriers;
  return parseFloat(tempsTotal.toFixed(2));
}

// Fonction de calcul principal (async) avec support de nombre_etages
async function calculerQuantitesAvance(body) {
  const {
    type, forme, hauteur, largeur, diametre, quantite,
    material, accessories,
    typePorte, typeFenetre, typeVitrage, epaisseurPanneau,
    nb_ouvriers = 1,
    unite_dimension = 'm', unite_surface = 'm²',
    options_speciales = [],
    isolation = [],
    nombre_etages = 1   // NOUVEAU : nombre d'étages
  } = body;

  // Quantité totale = quantité par étage * nombre d'étages
  const quantiteTotale = quantite * nombre_etages;

  // Récupération des coefficients depuis la BD
  const coeffMateriau = await getCoefficient(type, material, 1.0);
  let coeffType = 1.0;
  if (type === 'porte' && typePorte) coeffType = await getCoefficient(type, typePorte, 1.0);
  if (type === 'fenetre' && typeFenetre) coeffType = await getCoefficient(type, typeFenetre, 1.0);
  let coeffVitrage = 1.0;
  if (type === 'fenetre' && typeVitrage) coeffVitrage = await getCoefficient(type, typeVitrage, 1.0);

  const hauteurM = convertirEnMetres(hauteur, unite_dimension);
  const largeurM = convertirEnMetres(largeur, unite_dimension);
  const surfaceUnitaireM2 = calculerSurfaceAvance(forme, hauteurM, largeurM, diametre ? convertirEnMetres(diametre, unite_dimension) : null);
  const perimetreM = calculerPerimetre(forme, hauteurM, largeurM);
  const tauxPerteReel = getWasteRate(material, type);
  const surfaceAvecPerteM2 = surfaceUnitaireM2 * (1 + tauxPerteReel / 100);
  const surfaceTotaleM2 = surfaceAvecPerteM2 * quantiteTotale;

  const surfaceUnitaire = convertirSurface(surfaceUnitaireM2, unite_surface);
  const surfaceTotale = convertirSurface(surfaceTotaleM2, unite_surface);

  const tempsFabrication = await calculerTempsFabricationAvance({
    surfaceUnitaireM2,
    quantite: quantiteTotale,
    coeffMateriau,
    coeffType,
    coeffVitrage,
    accessoriesDetail: accessories,
    epaisseurPanneau,
    nb_ouvriers,
    optionsSpecialesList: options_speciales,
    isolationList: isolation
  });

  const result = {
    type_ouverture: type === 'porte' ? 'Porte' : 'Fenêtre',
    forme,
    hauteur: hauteur,
    largeur: largeur,
    unite_dimension,
    diametre: diametre || null,
    quantite_par_etage: quantite,           // NOUVEAU
    nombre_etages: nombre_etages,           // NOUVEAU
    quantite_totale: quantiteTotale,        // NOUVEAU
    material: material || 'non spécifié',
    surface_unitaire: parseFloat(surfaceUnitaire.toFixed(2)),
    unite_surface,
    perimetre_m: parseFloat(perimetreM.toFixed(2)),
    taux_perte_applique: tauxPerteReel,
    surface_totale: parseFloat(surfaceTotale.toFixed(2)),
    temps_fabrication_heures: tempsFabrication,
    nb_ouvriers: nb_ouvriers,
    details_temps: {
      temps_base: 2.0,
      temps_par_m2: parseFloat((surfaceUnitaireM2 * 1.2).toFixed(2)),
      temps_accessoires: parseFloat((tempsFabrication * nb_ouvriers / quantiteTotale - 2.0 - surfaceUnitaireM2 * 1.2).toFixed(2))
    }
  };

  if (type === 'porte' && typePorte) result.type_porte = typePorte;
  if (type === 'fenetre' && typeFenetre) result.type_fenetre = typeFenetre;
  if (type === 'fenetre' && typeVitrage) result.type_vitrage = typeVitrage;
  if (accessories && accessories.length > 0) result.accessoires = accessories;
  if (epaisseurPanneau) result.epaisseur_panneau_mm = epaisseurPanneau;
  if (options_speciales && options_speciales.length > 0) result.options_speciales = options_speciales;
  if (isolation && isolation.length > 0) result.isolation = isolation;

  return result;
}

// ========== Validation ==========
const VALID_MATERIALS = ['bois', 'aluminium', 'pvc', 'fer'];
const VALID_PORTE_TYPES = ['simple', 'double', 'coulissante', 'blindee'];
const VALID_FENETRE_TYPES = ['fixe', 'oscillo_battant', 'coulissante'];
const VALID_VITRAGE_TYPES = ['simple', 'double', 'securise', 'triple', 'feuillete'];
const VALID_ACCESSOIRES_TYPES = [
  'charnieres', 'poignee_simple', 'poignee_luxe', 'poignee_moderne',
  'serrure_simple', 'serrure_securite', 'verrou_secondaire', 'cylindre_haut_securite',
  'systeme_coulissant', 'rail_simple', 'rail_double', 'ralentisseur', 'ralentisseur_cache',
  'cadre_supplementaire'
];
const VALID_OPTIONS = ['traitement_anti_rouille', 'finition_decorative', 'isolation_acoustique', 'installation_incluse'];
const VALID_ISOLATION = ['joint', 'silicone', 'mousse'];
const MIN_DIMENSION = 0.01;
const MAX_EPAISSEUR = 100;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function validerDimensions(hauteurM, largeurM, typeOuverture) {
  const max = typeOuverture === 'porte' ? 5.0 : 3.0;
  if (hauteurM < MIN_DIMENSION || hauteurM > max) {
    throw new Error(`Hauteur invalide (${hauteurM}m) – doit être entre ${MIN_DIMENSION} et ${max}m`);
  }
  if (largeurM < MIN_DIMENSION || largeurM > max) {
    throw new Error(`Largeur invalide (${largeurM}m) – doit être entre ${MIN_DIMENSION} et ${max}m`);
  }
  return true;
}

function nettoyerCacheResultats() {
  try {
    const results = JSON.parse(fs.readFileSync('./data/results.json', 'utf8'));
    const now = Date.now();
    const filtered = results.results.filter(r => now - new Date(r.createdAt).getTime() < CACHE_TTL_MS);
    if (filtered.length !== results.results.length) {
      results.results = filtered;
      fs.writeFileSync('./data/results.json', JSON.stringify(results, null, 2));
    }
  } catch (err) {}
}

const logDir = path.join(__dirname, 'logs');
if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
const logFile = path.join(logDir, 'calculs.log');
function logToFile(msg) { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`); }

// ========== Routes publiques (sans auth) ==========
app.post('/api/v1/auth/register', async (req, res) => {
  const { nom, email, motDePasse } = req.body;
  if (!nom || !email || !motDePasse) return res.status(400).json({ success: false, error: { message: 'Champs requis' } });
  try {
    const existing = await sql`SELECT * FROM users WHERE email = ${email}`;
    if (existing.length) return res.status(400).json({ success: false, error: { message: 'Email déjà utilisé' } });
    const hashed = await bcrypt.hash(motDePasse, 10);
    const newUser = await sql`
      INSERT INTO users (name, email, password, role)
      VALUES (${nom}, ${email}, ${hashed}, 'CLIENT')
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
    if (!users.length) return res.status(401).json({ success: false, error: { message: 'Identifiants invalides' } });
    const user = users[0];
    const valid = await bcrypt.compare(motDePasse, user.password);
    if (!valid) return res.status(401).json({ success: false, error: { message: 'Identifiants invalides' } });

    const accessToken = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      JWT_SECRET,
      { expiresIn: ACCESS_TOKEN_EXPIRY }
    );
    const refreshToken = jwt.sign(
      { id: user.id },
      REFRESH_TOKEN_SECRET,
      { expiresIn: `${REFRESH_TOKEN_EXPIRY_DAYS}d` }
    );
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + REFRESH_TOKEN_EXPIRY_DAYS);
    await sql`
      INSERT INTO refresh_tokens (user_id, token, expires_at)
      VALUES (${user.id}, ${refreshToken}, ${expiresAt})
    `;
    res.json({
      success: true,
      data: {
        accessToken,
        refreshToken,
        user: { id: user.id, nom: user.name, email: user.email, role: user.role }
      }
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: { message: 'Erreur interne du serveur' } });
  }
});

app.post('/api/v1/auth/refresh', async (req, res) => {
  const { refreshToken } = req.body;
  if (!refreshToken) return res.status(400).json({ success: false, error: { message: 'Refresh token requis' } });
  try {
    const decoded = jwt.verify(refreshToken, REFRESH_TOKEN_SECRET);
    const stored = await sql`
      SELECT * FROM refresh_tokens
      WHERE token = ${refreshToken} AND expires_at > NOW()
    `;
    if (stored.length === 0) {
      return res.status(401).json({ success: false, error: { message: 'Refresh token invalide ou expiré' } });
    }
    const users = await sql`SELECT * FROM users WHERE id = ${decoded.id}`;
    if (users.length === 0) return res.status(401).json({ success: false, error: { message: 'Utilisateur introuvable' } });
    const user = users[0];
    const newAccessToken = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      JWT_SECRET,
      { expiresIn: ACCESS_TOKEN_EXPIRY }
    );
    res.json({ success: true, data: { accessToken: newAccessToken } });
  } catch (err) {
    console.error(err);
    res.status(401).json({ success: false, error: { message: 'Refresh token invalide' } });
  }
});

app.get('/api/v1/sante', (req, res) => res.json({ success: true, data: { status: 'OK', version: '4.1.0' } }));
app.get('/api/v1/materiaux', (req, res) => {
  const page = parseInt(req.query.page) || 1, limit = parseInt(req.query.limit) || 5;
  const start = (page-1)*limit, end = start+limit;
  const paginated = materiaux.materiaux.slice(start, end);
  const total = materiaux.materiaux.length;
  res.json({ success: true, trace_id: uuidv4(), timestamp: new Date().toISOString(), data: { donnees: paginated, pagination: { page, par_page: limit, total, total_pages: Math.ceil(total/limit), suivant: page < Math.ceil(total/limit), precedent: page > 1 } } });
});
app.get('/api/v1/coefficients', (req, res) => res.json({ success: true, trace_id: uuidv4(), timestamp: new Date().toISOString(), data: coefficients }));

// ========== Middleware d'authentification ==========
const auth = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ success: false, error: { message: 'Token manquant ou invalide' } });
  const token = authHeader.split(' ')[1];
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch(err) {
    return res.status(401).json({ success: false, error: { message: 'Token expiré ou invalide' } });
  }
};

// ========== Routes protégées ==========
app.post('/api/v1/auth/logout', auth, async (req, res) => {
  const { refreshToken } = req.body;
  if (refreshToken) {
    await sql`DELETE FROM refresh_tokens WHERE token = ${refreshToken}`;
  }
  res.json({ success: true, message: 'Déconnecté' });
});

app.get('/api/v1/projets', auth, async (req, res) => {
  try {
    const projects = await sql`SELECT project_id as id, name, description, status, created_at FROM projects WHERE user_id = ${req.user.id} ORDER BY created_at DESC`;
    res.json({ success: true, data: projects });
  } catch(err) { res.status(500).json({ success: false, error: { message: err.message } }); }
});

app.post('/api/v1/projets', auth, async (req, res) => {
  const { nom, description } = req.body;
  if (!nom) return res.status(400).json({ success: false, error: { message: 'Nom requis' } });
  try {
    const newProject = await sql`INSERT INTO projects (user_id, name, description) VALUES (${req.user.id}, ${nom}, ${description || ''}) RETURNING project_id as id, name, description, created_at`;
    res.status(201).json({ success: true, data: newProject[0] });
  } catch(err) { res.status(500).json({ success: false, error: { message: err.message } }); }
});

app.put('/api/v1/projets/:id', auth, async (req, res) => {
  const { nom, description } = req.body;
  try {
    const updated = await sql`UPDATE projects SET name=${nom}, description=${description || ''}, updated_at=NOW() WHERE project_id=${req.params.id} AND user_id=${req.user.id} RETURNING project_id as id, name, description, created_at`;
    if (!updated.length) return res.status(404).json({ success: false, error: { message: 'Projet non trouvé' } });
    res.json({ success: true, data: updated[0] });
  } catch(err) { res.status(500).json({ success: false, error: { message: err.message } }); }
});

app.post('/api/v1/projets/:projectId/inputs', auth, async (req, res) => {
  const { projectId } = req.params;
  try {
    const project = await sql`SELECT * FROM projects WHERE project_id=${projectId} AND user_id=${req.user.id}`;
    if (!project.length) return res.status(404).json({ success: false, error: { message: 'Projet non trouvé' } });
    const categorySlug = req.body.type === 'porte' ? 'porte' : 'fenetre';
    const cat = await sql`SELECT category_id FROM categories WHERE slug=${categorySlug}`;
    const catId = cat.length ? cat[0].category_id : null;
    const newInput = await sql`INSERT INTO project_details (project_id, category_id, values) VALUES (${projectId}, ${catId}, ${req.body}) RETURNING id, created_at`;
    res.status(201).json({ success: true, data: { id: newInput[0].id, projectId, valeurs: req.body, createdAt: newInput[0].created_at } });
  } catch(err) { res.status(500).json({ success: false, error: { message: err.message } }); }
});

// ========== Route : Récupérer formulaire dynamique ==========
app.get('/api/v1/categories/:slug/form', auth, async (req, res) => {
  const { slug } = req.params;
  try {
    const formula = await getFormulaByCategory(slug);
    if (!formula) {
      return res.status(404).json({ success: false, error: { message: 'Aucune formule trouvée pour cette catégorie' } });
    }
    const fields = await sql`
      SELECT fd.field_id, fd.label_en, fd.label_ar, ft.name_en as type, u.symbol as unit, fd.required, fd.default_value, fd.sort_order
      FROM field_definitions fd
      JOIN field_types ft ON fd.field_type_id = ft.field_type_id
      LEFT JOIN units u ON fd.unit_id = u.unit_id
      WHERE fd.formula_id = ${formula.formula_id}
      ORDER BY fd.sort_order
    `;
    res.json({ success: true, data: { formula, fields } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

// ========== Route de calcul (avec support de nombre_etages) ==========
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
    } catch(e) {}
  }
  try {
    let items = Array.isArray(req.body) ? req.body : [req.body];
    const resultsArray = [];
    for (let idx = 0; idx < items.length; idx++) {
      const body = items[idx];
      const {
        type, forme, hauteur, largeur, quantite = 1, material, accessories,
        typePorte, typeFenetre, typeVitrage, epaisseurPanneau,
        unite_dimension = 'm', unite_surface = 'm²', nb_ouvriers = 1,
        options_speciales = [], isolation = [],
        optimiser_decoupe = false, longueur_barre,
        nombre_etages = 1   // NOUVEAU
      } = body;

      // Validations
      if (!type || !forme || hauteur === undefined || largeur === undefined)
        throw new Error(`Item ${idx}: type, forme, hauteur, largeur requis`);
      if (!['porte', 'fenetre'].includes(type))
        throw new Error(`Item ${idx}: type doit être porte ou fenetre`);
      if (!VALID_MATERIALS.includes(material))
        throw new Error(`Item ${idx}: material invalide`);
      if (type === 'porte' && typePorte && !VALID_PORTE_TYPES.includes(typePorte))
        throw new Error(`Item ${idx}: typePorte invalide`);
      if (type === 'fenetre' && typeFenetre && !VALID_FENETRE_TYPES.includes(typeFenetre))
        throw new Error(`Item ${idx}: typeFenetre invalide`);
      if (type === 'fenetre' && typeVitrage && !VALID_VITRAGE_TYPES.includes(typeVitrage))
        throw new Error(`Item ${idx}: typeVitrage invalide`);
      if (epaisseurPanneau !== undefined && (epaisseurPanneau < 0 || epaisseurPanneau > MAX_EPAISSEUR))
        throw new Error(`Item ${idx}: epaisseurPanneau entre 0 et ${MAX_EPAISSEUR} mm`);
      if (!['m', 'cm', 'mm'].includes(unite_dimension))
        throw new Error(`Item ${idx}: unite_dimension doit être m, cm ou mm`);
      if (!['m²', 'cm²'].includes(unite_surface))
        throw new Error(`Item ${idx}: unite_surface doit être m² ou cm²`);
      if (accessories && !Array.isArray(accessories))
        throw new Error(`Item ${idx}: accessories doit être un tableau`);
      if (accessories && accessories.some(a => !VALID_ACCESSOIRES_TYPES.includes(a.type)))
        throw new Error(`Item ${idx}: type d'accessoire invalide`);
      if (options_speciales && !options_speciales.every(o => VALID_OPTIONS.includes(o)))
        throw new Error(`Item ${idx}: option spéciale invalide`);
      if (isolation && !isolation.every(i => VALID_ISOLATION.includes(i)))
        throw new Error(`Item ${idx}: isolation invalide`);
      if (nombre_etages < 1 || nombre_etages > 100)
        throw new Error(`Item ${idx}: nombre_etages doit être entre 1 et 100`);

      const hauteurM = convertirEnMetres(hauteur, unite_dimension);
      const largeurM = convertirEnMetres(largeur, unite_dimension);
      validerDimensions(hauteurM, largeurM, type);

      const params = {
        type, forme, hauteur, largeur, quantite, material, accessories,
        typePorte, typeFenetre, typeVitrage, epaisseurPanneau,
        nb_ouvriers, unite_dimension, unite_surface, options_speciales, isolation,
        nombre_etages   // transmis
      };
      let resultat = await calculerQuantitesAvance(params);

      if (optimiser_decoupe && longueur_barre && type === 'porte') {
        const pieces = [{ longueur: resultat.perimetre_m, quantite: resultat.quantite_totale }];
        resultat.optimisation_decoupe = optimiserDecoupe(longueur_barre, pieces);
      }
      resultsArray.push(resultat);
    }
    const finalResult = items.length === 1 ? resultsArray[0] : resultsArray;
    if (idempotencyKey) {
      try {
        let results = { results: [] };
        if (fs.existsSync('./data/results.json')) results = JSON.parse(fs.readFileSync('./data/results.json', 'utf8'));
        results.results.push({ id: uuidv4(), userId: req.user.id, resultat: finalResult, idempotencyKey, createdAt: new Date().toISOString() });
        fs.writeFileSync('./data/results.json', JSON.stringify(results, null, 2));
        logToFile(`Nouveau calcul: ${idempotencyKey}`);
      } catch(e) { console.error(e); }
    }
    res.status(201).json({ success: true, trace_id: uuidv4(), timestamp: new Date().toISOString(), data: finalResult });
  } catch(err) {
    logToFile(`Erreur: ${err.message}`);
    res.status(400).json({ success: false, error: { message: err.message } });
  }
});

// ========== Optimisation découpe ==========
function optimiserDecoupe(barreLength, pieces, epaisseur = 0) {
  const liste = [];
  pieces.forEach(p => { for (let i = 0; i < p.quantite; i++) liste.push(p.longueur); });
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
    if (!placed) barres.push({ restant: barreLength - piece, pieces: [piece] });
  }
  const totalDemande = liste.reduce((a, b) => a + b, 0);
  const totalBarresLength = barres.length * barreLength;
  const perteTotale = totalBarresLength - totalDemande;
  return {
    barres_necessaires: barres.length,
    longueur_barre: barreLength,
    epaisseur,
    total_demande_m: parseFloat(totalDemande.toFixed(2)),
    total_materiel_m: parseFloat(totalBarresLength.toFixed(2)),
    perte_totale_m: parseFloat(perteTotale.toFixed(2)),
    taux_perte_optimal: parseFloat((perteTotale / totalBarresLength * 100).toFixed(2)),
    details: barres.map((b, i) => ({ barre_no: i + 1, pieces: b.pieces, reste: parseFloat(b.restant.toFixed(2)) }))
  };
}

app.post('/api/v1/optimiser-decoupe', (req, res) => {
  try {
    const { longueur_barre, pieces, epaisseur } = req.body;
    if (!longueur_barre || !pieces || !Array.isArray(pieces))
      return res.status(400).json({ success: false, error: { message: "longueur_barre et pieces requis" } });
    res.json({ success: true, trace_id: uuidv4(), timestamp: new Date().toISOString(), data: optimiserDecoupe(longueur_barre, pieces, epaisseur || 0) });
  } catch (err) {
    res.status(500).json({ success: false, error: { message: err.message } });
  }
});

// ========== Swagger & Frontend ==========
const swaggerDocument = YAML.load('./swagger.yaml');
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.listen(PORT, () => {
  console.log(`✅ Serveur pro démarré sur http://localhost:${PORT}`);
  console.log(`📘 Swagger: http://localhost:${PORT}/api-docs`);
});