// Side-effect module: server.js imports it FIRST, so a pending restore (OPS-02) is applied before
// app.js and services/db.js open the database. It must stay free of database imports.
import { applyPendingRestore } from './applyPendingRestore.js';

try {
  applyPendingRestore();
} catch (error) {
  console.error(
    '[restore] Pending restore could not be applied; current data kept:',
    error.message,
  );
}
