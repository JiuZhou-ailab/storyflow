# Dependency patches

`package.json` and `bun.lock` apply these patches during frozen installs, including
the Windows hoisted install. No install-time scripts or credentials are required.

- `app-builder-lib@26.4.0.patch` backports upstream
  [7abb30e / #10101](https://github.com/electron-userland/electron-builder/commit/7abb30e393326676237862163a115c96e2f0e80d):
  `security set-key-partition-list -k` needs the generated keychain password,
  while `security import -P` needs the certificate password. Remove the patch
  when the locked electron-builder release includes this fix; the installed-code
  regression in `scripts/build/macos-keychain-password.test.ts` must still pass.

- `markitdown-js@0.0.14.patch` gives SheetJS 0.20.3's ESM entry point the
  Node filesystem already imported by MarkItDown as `fs16`. Without `set_fs`,
  `XLSX.readFile` fails even for valid workbooks. The CommonJS entry point
  already loads `fs`. Recheck the patch when upgrading either dependency
  with `bun test ./scripts/build/attachment-package.isolated.ts`.

- `pdf-parse-tt-message-gone@1.1.2.patch` makes MarkItDown's existing default
  PDF.js (`v1.10.100`) import static so esbuild does not ship four parser versions.
  Storyflow does not select other versions; explicit unsupported versions fail.
  Remove/revalidate this patch when upgrading the converter or when upstream
  provides equivalent static loading. `scripts/build/attachment-package.isolated.ts`
  exercises the production attachment bundle with real single/multipage, Chinese,
  and corrupt PDFs, including original-byte and hash preservation.
