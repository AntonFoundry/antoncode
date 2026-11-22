project(
  'anton-linux-shell',
  'c',
  version: '0.1.0',
  meson_version: '>= 0.61.0',
  default_options: ['c_std=c11', 'warning_level=2'],
)

gtk = dependency('gtk+-3.0', required: get_option('with_gtk'))
webkit = dependency('webkit2gtk-4.0', required: get_option('with_gtk'))
appindicator = dependency('ayatana-appindicator3-0.1', required: get_option('with_tray'))
curl = dependency('libcurl', required: true)

executable(
  'anton-linux-shell',
  'src/main.c',
  'src/status.c',
  dependencies: [gtk, webkit, appindicator, curl],
  install: true,
)
