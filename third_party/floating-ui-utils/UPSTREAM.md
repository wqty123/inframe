# @floating-ui/utils vendored copy

- Upstream: https://github.com/floating-ui/floating-ui (`@floating-ui/utils` npm package)
- Version: 0.2.10
- License: MIT (see https://github.com/floating-ui/floating-ui/blob/master/LICENSE)
- Provenance: npm registry tarball `@floating-ui/utils-0.2.10.tgz`, extracted verbatim.
- Rationale: runtime positioning math for whitespace-aware overlay placement
  (issue #67 P1). Vendored because the sandboxed CI/dev environments cannot
  reliably reach the npm registry; the dependency is referenced as a `file:`
  dependency so `npm install` works fully offline. Do not modify the contents;
  upgrade by replacing with a newer upstream tarball.
