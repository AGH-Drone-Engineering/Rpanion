const express = require('express')
const { body, validationResult } = require('express-validator')
const validator = require('validator')
const { sendApiError, sendValidationError } = require('../../../server/apiResponses')

function createGsRouter ({ gsManager, auth }) {
  const { authenticateToken, users } = auth
  const router = express.Router()

  const route = (method, path, checks, action) => {
    router[method](path, authenticateToken, checks, async (req, res) => {
      const errors = validationResult(req)
      if (!errors.isEmpty()) return sendValidationError(res, errors)
      try {
        return await action(req, res)
      } catch (err) {
        console.error(`Error in ${path}: ${err.message || err}`)
        return sendApiError(res, err.status || 500, err)
      }
    })
  }

  const username = (req) => (req.user ? req.user.username : 'admin')

  // req.user is unset when authentication is disabled
  const passwordOk = async (req, password) => {
    if (!req.user) return true
    return users.checkLoginDetails(req.user.username, password)
  }

  const fullStatus = () => gsManager.status()

  const droneN = body().custom((v, { req }) => /^\d{1,3}$/.test(req.params.n))

  route('get', '/api/gs', [], async (req, res) => res.json(await fullStatus()))

  route('put', '/api/gs/radio', [
    body('radio').isObject(),
    body('power').isObject(),
    body('codec').isIn(['H264', 'H265'])
  ], async (req, res) => {
    await gsManager.setRadio(req.body.radio, req.body.power, req.body.codec)
    return res.json(await fullStatus())
  })

  route('post', '/api/gs/drones/:n/key', [droneN], async (req, res) => {
    await gsManager.newKey(Number(req.params.n))
    return res.json(await fullStatus())
  })

  route('post', '/api/gs/drones/:n/bundle', [droneN], async (req, res) => {
    const password = typeof req.body.password === 'string' ? validator.escape(req.body.password) : ''
    if (!(await passwordOk(req, password))) {
      return sendApiError(res, 401, 'Wrong password')
    }
    const n = Number(req.params.n)
    const text = await gsManager.bundle(n)
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Content-Disposition', `attachment; filename="drone${n}.wfb"`)
    return res.send(text)
  })

  route('get', '/api/gs/links', [], async (req, res) => res.json(await gsManager.links()))

  route('post', '/api/gs/password', [
    body('password').isString().escape(),
    body('newPassword').isString().escape().isLength({ min: 2, max: 20 })
  ], async (req, res) => {
    if (!(await users.checkLoginDetails(username(req), req.body.password))) {
      return sendApiError(res, 401, 'Wrong password')
    }
    if (!(await users.changePassword(username(req), req.body.newPassword))) {
      return sendApiError(res, 500, 'Password change failed')
    }
    return res.json({ error: null })
  })

  route('post', '/api/gs/reboot', [], async (req, res) => {
    await gsManager.reboot()
    return res.json({ error: null })
  })

  return router
}

module.exports = createGsRouter
