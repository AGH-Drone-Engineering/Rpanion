// Run as root by install.sh: create missing drone keys, then apply the config once
const GsManager = require('./gsManager')

async function applyConfig (manager) {
  const config = manager.config()
  for (const { n } of config.drones) {
    try {
      await manager.sudo('dronekey', String(n))
    } catch (e) {
      if (e.code !== 3) throw e
      await manager.sudo('newkey', String(n))
    }
  }
  await manager.apply(config)
}

module.exports = applyConfig

if (require.main === module) {
  applyConfig(new GsManager()).catch((e) => {
    console.error(e.message)
    process.exit(1)
  })
}
