/** Creates the exam duty tables now (they also create themselves on first use).  node src/db/migrate_exam_duties.js */
require('dotenv').config()
require('../controllers/examDutiesController').ensure().then(() => { console.log('  ✅ exam_sessions + exam_duties ready'); process.exit(0) }).catch((e) => { console.error(e); process.exit(1) })