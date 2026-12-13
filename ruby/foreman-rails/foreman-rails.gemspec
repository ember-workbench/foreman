# frozen_string_literal: true

require_relative "../foreman-harness/lib/foreman/harness/version"

Gem::Specification.new do |spec|
  spec.name = "foreman-rails"
  spec.version = Foreman::Harness::VERSION
  spec.authors = ["Joe Gaudet"]
  spec.email = ["joe@joegaudet.com"]

  spec.summary = "The Rails engine of Foreman: the JSON:API on ActiveRecord, the session events over ActionCable " \
                 "through Dovetail, and a Pundit-style policy hook."
  spec.homepage = "https://joegaudet.com/foreman/"
  spec.license = "MIT"
  spec.required_ruby_version = ">= 3.3"

  spec.metadata["source_code_uri"] = "https://github.com/ember-workbench/foreman/tree/main/ruby/foreman-rails"
  spec.metadata["bug_tracker_uri"] = "https://github.com/ember-workbench/foreman/issues"
  spec.metadata["rubygems_mfa_required"] = "true"

  spec.files = Dir["lib/**/*.rb", "db/migrate/*.rb", "README.md"]
  spec.require_paths = ["lib"]

  spec.add_dependency "actioncable", ">= 7.1", "< 9"
  spec.add_dependency "activerecord", ">= 7.1", "< 9"
  spec.add_dependency "dovetail-rails", "~> 1.0"
  spec.add_dependency "foreman-harness", Foreman::Harness::VERSION
  spec.add_dependency "railties", ">= 7.1", "< 9"
end
