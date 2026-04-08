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

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'supersecretkey';

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Helper functions for JSON storage
const readJson = (file) => JSON.parse(fs.readFileSync(`./data/${file}.json`, 'utf8'));
const writeJson = (file, data) => fs.writeFileSync(`./data/${file}.json`, JSON.stringify(data, null, 2));

// Load static data
const materiaux = JSON.parse(fs.readFileSync('./data/materiaux.json', 'utf8'));
const coefficients = JSON.parse(fs.readFileSync('./data/coefficients.json', 'utf8'));

// ========== Fonctions métier ==========
function calculerSurface(forme, hauteur, largeur) {
  switch (forme) {
    case 'rectangle': return hauteur * largeur;
    case 'carre': return hauteur * hauteur;
    case 'cercle': return Math.PI * Math.pow(largeur / 2, 2);
    case 'triangle': return (largeur * hauteur) / 2;
    default: return hauteur * largeur;
  }
}

function calculerQuantites(body) {
  const { type, hauteur, largeur, quantite, taux_perte, forme, accessoires, vitrage } = body;
  const surfaceUnitaire = calculerSurface(forme, hauteur, largeur);
  const surfaceAvecPerte = surfaceUnitaire * (1 + taux_perte / 100);
  const surfaceTotale = surfaceAvecPerte * quantite;
  const { temps_base_heures, coefficient_par_m2, coefficient_par_accessoire } = coefficients.temps_fabrication;
  const nbAccessoires = accessoires || 0;
  const tempsFabrication = (temps_base_heures + (surfaceUnitaire * coefficient_par_m2) + (nbAccessoires * coefficient_par_accessoire)) * quantite;
  const result = {
    type_ouverture: type === 'porte' ? 'Porte' : 'Fenêtre',
    forme,
    hauteur_m: hauteur,
    largeur_m: largeur,
    quantite,
    surface_unitaire_m2: parseFloat(surfaceUnitaire.toFixed(2)),
    taux_perte,
    surface_totale_m2: parseFloat(surfaceTotale.toFixed(2)),
    temps_fabrication_heures: parseFloat(tempsFabrication.toFixed(2)),
    nombre_accessoires: nbAccessoires
  };
  if (type === 'fenetre' && vitrage) result.type_vitrage = vitrage;
  return result;
}

// ========== Routes publiques ==========
app.post('/api/v1/auth/register', async (req, res) => {
  const { nom, email, motDePasse } = req.body;
  if (!nom || !email || !motDePasse) return res.status(400).json({ success: false, error: { message: 'Champs requis' } });
  const users = readJson('users');
  if (users.users.find(u => u.email === email)) return res.status(400).json({ success: false, error: { message: 'Email déjà utilisé' } });
  const hashedPassword = await bcrypt.hash(motDePasse, 10);
  const newUser = { id: uuidv4(), nom, email, motDePasseHash: hashedPassword };
  users.users.push(newUser);
  writeJson('users', users);
  res.status(201).json({ success: true, data: { id: newUser.id, nom, email } });
});

app.post('/api/v1/auth/login', async (req, res) => {
  const { email, motDePasse } = req.body;
  const users = readJson('users');
  const user = users.users.find(u => u.email === email);
  if (!user) return res.status(401).json({ success: false, error: { message: 'Identifiants invalides' } });
  const valid = await bcrypt.compare(motDePasse, user.motDePasseHash);
  if (!valid) return res.status(401).json({ success: false, error: { message: 'Identifiants invalides' } });
  const token = jwt.sign({ id: user.id, email: user.email }, JWT_SECRET, { expiresIn: '24h' });
  res.json({ success: true, data: { token, user: { id: user.id, nom: user.nom, email: user.email } } });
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

// ========== Routes protégées ==========
app.get('/api/v1/projets', auth, (req, res) => {
  const projects = readJson('projects');
  const userProjects = projects.projects.filter(p => p.userId === req.user.id);
  res.json({ success: true, data: userProjects });
});

app.post('/api/v1/projets', auth, (req, res) => {
  const { nom, description } = req.body;
  if (!nom) return res.status(400).json({ success: false, error: { message: 'Nom requis' } });
  const projects = readJson('projects');
  const newProject = { id: uuidv4(), userId: req.user.id, nom, description, createdAt: new Date().toISOString() };
  projects.projects.push(newProject);
  writeJson('projects', projects);
  res.status(201).json({ success: true, data: newProject });
});

app.put('/api/v1/projets/:id', auth, (req, res) => {
  const { nom, description } = req.body;
  const projects = readJson('projects');
  const index = projects.projects.findIndex(p => p.id === req.params.id && p.userId === req.user.id);
  if (index === -1) return res.status(404).json({ success: false, error: { message: 'Projet non trouvé' } });
  projects.projects[index] = { ...projects.projects[index], nom, description };
  writeJson('projects', projects);
  res.json({ success: true, data: projects.projects[index] });
});

app.delete('/api/v1/projets/:id', auth, (req, res) => {
  const projects = readJson('projects');
  const newList = projects.projects.filter(p => !(p.id === req.params.id && p.userId === req.user.id));
  if (newList.length === projects.projects.length) return res.status(404).json({ success: false, error: { message: 'Projet non trouvé' } });
  projects.projects = newList;
  writeJson('projects', projects);
  res.json({ success: true, message: 'Projet supprimé' });
});

app.post('/api/v1/projets/:projectId/inputs', auth, (req, res) => {
  const { projectId } = req.params;
  const projects = readJson('projects');
  const project = projects.projects.find(p => p.id === projectId && p.userId === req.user.id);
  if (!project) return res.status(404).json({ success: false, error: { message: 'Projet non trouvé' } });
  const inputs = readJson('inputs');
  const newInput = { id: uuidv4(), projectId, userId: req.user.id, valeurs: req.body, createdAt: new Date().toISOString() };
  inputs.inputs.push(newInput);
  writeJson('inputs', inputs);
  res.status(201).json({ success: true, data: newInput });
});

app.post('/api/v1/calculer', auth, async (req, res) => {
  const idempotencyKey = req.headers['idempotency-key'];
  if (idempotencyKey) {
    const results = readJson('results');
    const existing = results.results.find(r => r.idempotencyKey === idempotencyKey);
    if (existing) return res.json({ success: true, data: existing.resultat, fromCache: true });
  }
  const resultat = calculerQuantites(req.body);
  const results = readJson('results');
  const newResult = { id: uuidv4(), userId: req.user.id, resultat, idempotencyKey, createdAt: new Date().toISOString() };
  results.results.push(newResult);
  writeJson('results', results);
  res.status(201).json({ success: true, data: resultat });
});

// ========== Swagger UI ==========
const swaggerDocument = YAML.load('./swagger.yaml');
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));

// ========== Frontend ==========
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start server
app.listen(PORT, () => {
  console.log(`✅ Serveur pro démarré sur http://localhost:${PORT}`);
  console.log(`📘 Swagger: http://localhost:${PORT}/api-docs`);
});