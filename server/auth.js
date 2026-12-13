// Imported by ground-station/
const express = require('express')
const crypto = require('crypto')
const jwt = require('jsonwebtoken')
const { check, validationResult } = require('express-validator')
const userLogin = require('./userLogin.js')

const AUTH_COOKIE = 'rpanion_token'

const authDisabled = () => process.env.NODE_ENV === 'development' || process.env.DISABLE_AUTH === '1'

function authCookieOptions (req) {
  return { httpOnly: true, sameSite: 'strict', path: '/', secure: req.secure }
}

function getBearerToken (req) {
  const authHeader = req.headers.authorization
  return typeof authHeader === 'string' ? authHeader.split(' ')[1] : undefined
}

function getCookieToken (req) {
  const cookieHeader = req.headers.cookie
  if (typeof cookieHeader !== 'string') {
    return undefined
  }
  for (const part of cookieHeader.split(';')) {
    const sep = part.indexOf('=')
    if (sep > 0 && part.slice(0, sep).trim() === AUTH_COOKIE) {
      return part.slice(sep + 1).trim()
    }
  }
  return undefined
}

function createAuth ({ secret, usersFile, disabled = authDisabled, onLogout = () => {} }) {
  const tokenSecret = secret || crypto.randomBytes(64).toString('hex')
  const users = new userLogin(usersFile)
  const tokenBlacklist = []

  function setAuthCookie (req, res, token, exp) {
    res.cookie(AUTH_COOKIE, token, { ...authCookieOptions(req), expires: new Date(exp * 1000) })
  }

  function verifyRequestToken (token, req, res, next) {
    if (disabled()) {
      return next()
    }

    // Socket.IO handshakes have no express response
    const isSocketIO = typeof res.status !== 'function'

    const sendError = (statusCode, message) => {
      if (isSocketIO) {
        return next(new Error(message))
      }
      return res.status(statusCode).json({ error: message, message })
    }

    if (!token) {
      return sendError(401, 'Access denied. No token provided.')
    }

    if (tokenBlacklist.includes(token)) {
      return sendError(401, 'Invalid token')
    }

    jwt.verify(token, tokenSecret, (err, user) => {
      if (err) {
        return sendError(403, 'Invalid token')
      }
      req.user = user
      next()
    })
  }

  function authenticateToken (req, res, next) {
    return verifyRequestToken(getBearerToken(req), req, res, next)
  }

  // Log and media downloads: Authorization header or login cookie
  function authenticateFileRequest (req, res, next) {
    return verifyRequestToken(getBearerToken(req) || getCookieToken(req), req, res, next)
  }

  const router = express.Router()

  router.post('/api/login', [check('username').escape().isLength({ min: 2, max: 20 }), check('password').escape().isLength({ min: 2, max: 20 })], async (req, res) => {
    const errors = validationResult(req)
    if (!errors.isEmpty()) {
      console.log('Bad POST vars in /api/login', { message: JSON.stringify(errors.array()) })
      return res.status(422).json({ error: JSON.stringify(errors.array()) })
    }
    const username = req.body.username
    const password = req.body.password

    users.checkLoginDetails(username, password).then((match) => {
      if (match) {
        const token = jwt.sign({ username }, tokenSecret, { expiresIn: '1h' })
        setAuthCookie(req, res, token, jwt.decode(token).exp)
        res.send({ token })
      } else {
        res.status(401).send(JSON.stringify({ error: 'Invalid username or password' }))
      }
    })
  })

  router.post('/api/logout', authenticateToken, async (req, res) => {
    const token = getBearerToken(req)

    tokenBlacklist.push(token)
    onLogout(token)
    const cookieToken = getCookieToken(req)
    if (cookieToken && cookieToken !== token) {
      tokenBlacklist.push(cookieToken)
    }
    res.clearCookie(AUTH_COOKIE, authCookieOptions(req))

    res.send({ token })
  })

  router.post('/api/auth', authenticateToken, async (req, res) => {
    const authEnabled = !disabled()

    // Refresh the download cookie
    if (authEnabled) {
      setAuthCookie(req, res, getBearerToken(req), req.user.exp)
    }

    res.setHeader('Content-Type', 'application/json')
    res.send(JSON.stringify({ authEnabled }))
  })

  return { router, authenticateToken, authenticateFileRequest, users }
}

module.exports = { createAuth }
