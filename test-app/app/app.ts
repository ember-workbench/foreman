import Application from '@ember/application'
import compatModules from '@embroider/virtual/compat-modules'
import Resolver from 'ember-resolver'
import loadInitializers from 'ember-load-initializers'
import config from 'test-app/config/environment'
// The Joinery tokens and styles. Every Foreman component builds on them (AGENTS.md).
import '@ember-joinery/ember/tokens.css'
import '@ember-joinery/ember/themes/zinc.css'
import '@ember-joinery/ember/joinery.css'

export default class App extends Application {
  modulePrefix = config.modulePrefix
  podModulePrefix = config.podModulePrefix
  Resolver = Resolver.withModules(compatModules)
}

loadInitializers(App, config.modulePrefix, compatModules)
