# @shinexsf/pi-plugin-types

TypeScript contract types for [pi-agent-platform](https://github.com/) plugins.

- **Types-only** package: no runtime exports. Use `import type` only.
- Published as `@shinexsf/pi-plugin-types` to the private registry.
- Versioned in lockstep with `@shinexsf/pi-server` (same version number).
- Subpath `@shinexsf/pi-plugin-types/web` provides the browser facet host types.

Plugin authors add it as a dev dependency:

```bash
npm i -D @shinexsf/pi-plugin-types
```

The package contract version (`piServer.apiVersion`) remains `"1"`.
