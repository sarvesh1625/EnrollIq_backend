/** Optional: creates the audit_logs table now (it is also created automatically on first use). node src/db/migrate_audit_logs.js */
require('dotenv').config()
require('../services/audit').ensure().then(() => { console.log('  ✅ audit_logs ready'); process.exit(0) })