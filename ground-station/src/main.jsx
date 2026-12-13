import React from 'react'
import { BrowserRouter } from 'react-router-dom'
import { createRoot } from 'react-dom/client'

import 'bootstrap/dist/css/bootstrap.css'
import '../../src/css/theme.css'
import './gs.css'

import GsRouter from './GsRouter.jsx'

createRoot(document.getElementById('root')).render(
  <BrowserRouter>
    <GsRouter />
  </BrowserRouter>
)
