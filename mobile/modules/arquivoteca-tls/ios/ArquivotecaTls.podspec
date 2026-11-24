Pod::Spec.new do |s|
  s.name           = 'ArquivotecaTls'
  s.version        = '0.1.0'
  s.summary        = 'Per-origin TLS leaf pinning for Arquivoteca'
  s.description    = s.summary
  s.license        = 'AGPL-3.0-or-later'
  s.author         = 'Arquivoteca contributors'
  s.homepage       = 'https://github.com/BarretoDiego/arquivoteca'
  s.platforms      = { :ios => '15.1' }
  s.source         = { :git => s.homepage }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = '**/*.swift'
end
