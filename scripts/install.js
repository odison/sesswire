if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('Sesswire requires Node.js 24 or newer.')
  process.exitCode = 1
} else {
  try {
    const { install } = await import('../src/installer/index.js')
    await install(process.argv.slice(2))
  } catch (error) {
    console.error('Sesswire installation failed. ' + error.message)
    process.exitCode = 1
  }
}
