/**
 * EnrollIQ — shared helpers for the new parent app routes.
 * Save as:  D:\enrooliq\CMR\backend\src\middleware\parentAuth.js
 */
const jwt = require('jsonwebtoken')
const { pool } = require('../db/pool')

const cleanPhone = (p) => String(p || '').replace(/\D/g, '').slice(-10)
const validPhone = (p) => /^[6-9]\d{9}$/.test(p)

function signParent({ phone, school_id, otp }) {
  const payload = { phone, school_id, role: 'parent' }
  if (otp) payload.otp_at = Date.now()
  return jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '30d' })
}

function parentAuth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1]
  if (!token) return res.status(401).json({ message: 'Not authenticated' })
  try {
    const d = jwt.verify(token, process.env.JWT_SECRET)
    if (d.role !== 'parent' || !d.phone || !d.school_id) return res.status(403).json({ message: 'Not authorized' })
    req.parent = d
    next()
  } catch { res.status(401).json({ message: 'Session expired. Please login again.' }) }
}

// the child must belong to THIS parent's phone AND this school
async function ownChild(req, res, next) {
  try {
    const id = Number(req.params.id || req.query.child_id || req.body?.child_id)
    if (!id) return res.status(400).json({ message: 'Child not specified' })
    const [[c]] = await pool.query(
      `SELECT * FROM students WHERE id=? AND parent_phone=? AND school_id=?`, [id, req.parent.phone, req.parent.school_id])
    if (!c) return res.status(403).json({ message: 'Not authorized' })
    req.child = c
    next()
  } catch (e) { next(e) }
}

async function myChildren(parent) {
  const [rows] = await pool.query(
    `SELECT * FROM students WHERE parent_phone=? AND school_id=? AND status='Active' ORDER BY id`, [parent.phone, parent.school_id])
  return rows
}

// "wrap" async handlers so thrown errors reach the error middleware
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

module.exports = { cleanPhone, validPhone, signParent, parentAuth, ownChild, myChildren, wrap }