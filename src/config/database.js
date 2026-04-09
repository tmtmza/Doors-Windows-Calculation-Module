// src/config/database.js
const postgres = require('postgres');

const sql = postgres(process.env.DATABASE_URL, {
  ssl: 'require', // Supabase يطلب تشفير SSL
});

module.exports = sql;