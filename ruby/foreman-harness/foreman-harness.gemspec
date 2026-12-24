# frozen_string_literal: true

require_relative "lib/foreman/harness/version"

Gem::Specification.new do |spec|
  spec.name = "foreman-harness"
  spec.version = Foreman::Harness::VERSION
  spec.authors = ["Joe Gaudet"]
  spec.email = ["joe@joegaudet.com"]

  spec.summary = "The Ruby core of Foreman: the protocol, the JSON:API resources and the Dovetail bridge, for Rack."
  spec.homepage = "https://joegaudet.com/foreman/"
  spec.license = "MIT"
  spec.required_ruby_version = ">= 3.3"

  spec.metadata["source_code_uri"] = "https://github.com/ember-workbench/foreman/tree/main/ruby/foreman-harness"
  spec.metadata["bug_tracker_uri"] = "https://github.com/ember-workbench/foreman/issues"
  spec.metadata["rubygems_mfa_required"] = "true"

  spec.files = Dir["lib/**/*.rb", "data/*.json", "README.md"]
  spec.require_paths = ["lib"]

  spec.add_dependency "dovetail", "~> 1.0"
  spec.add_dependency "rack", ">= 2.2", "< 4"
end
