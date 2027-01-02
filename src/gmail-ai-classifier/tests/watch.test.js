const { watchServices } = require('./helpers/watch')

describe('watchServices', () => {
  const make = (isSafe = true) => {
    const services = {
      PropertiesService: { getProperty: () => null },
      DriveApp: { createFile: () => ({}) },
    }
    let interrupted = 0
    return {
      watch: watchServices(services, 2, () => interrupted++, isSafe),
      read: (w) => w.services.PropertiesService.getProperty('SAFETY_PAUSED'),
    }
  }

  test('reports a second file created without a new guard', () => {
    const { watch } = make()
    const { DriveApp } = watch.services
    DriveApp.createFile('a')
    DriveApp.createFile('b')
    DriveApp.createFile('c')
    expect(watch.startedAfter()).toEqual(['DriveApp.createFile'])
  })

  test('lets an existing install finish the change it is in', () => {
    const { watch } = make(false)
    const { DriveApp } = watch.services
    DriveApp.createFile('a')
    DriveApp.createFile('b')
    DriveApp.createFile('c')
    expect(watch.startedAfter()).toEqual([])
  })

  test('reports nothing when the interruption never comes', () => {
    const { watch } = make()
    watch.services.DriveApp.createFile('a')
    expect(watch.startedAfter()).toEqual([])
  })
})
