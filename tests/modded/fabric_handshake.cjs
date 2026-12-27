// Test helper only (tests/modded): lets a mineflayer client past Fabric API's registry sync, which turns vanilla
// clients away from a server with mods. It declares that it can take the registry sync channel, then answers the
// sync with "complete" without remapping anything, so the bot keeps the server's numbering, where the vanilla ids
// are unchanged and a mod's blocks and items come after them (modded_registry.js deals with those).
module.exports = function fabricHandshake (client, log = () => {}) {
  client.on('state', (state) => {
    if (state !== 'configuration') return
    client.write('custom_payload', { channel: 'minecraft:register', data: Buffer.from('fabric:registry/sync\0fabric:registry/sync/complete') })
    log('sent minecraft:register')
  })
  client.on('custom_payload', (packet) => {
    if (client.state !== 'configuration') return
    log(`config payload ${packet.channel} (${packet.data?.length} bytes)`)
    if (packet.channel === 'fabric:registry/sync') {
      client.write('custom_payload', { channel: 'fabric:registry/sync/complete', data: Buffer.alloc(0) })
      log('sent fabric:registry/sync/complete')
    }
  })
}
