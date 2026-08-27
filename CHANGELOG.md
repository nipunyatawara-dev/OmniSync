# Changelog

## 0.5b

### Added
- **Native macOS Application Menu**: Full system menu hierarchy (`OmniSync`, `File`, `Edit`, `Repository`, `View`, `Window`, `Help`) with standard macOS shortcuts (`⌘,`, `⌘1`–`⌘5`, `⌘N`, `⌘O`, `⌘W`, `⌘⇧F`, `⌘⇧P`, `⌘P`, `⌥⌘R`, `⌘B`, `⌃\``, `⌘⇧O`).
- **macOS Secondary-Click Context Menus**: Native AppKit context menus across the application:
  - **File Tree**: *Open in Editor*, *Reveal in Finder*, *Copy Relative Path*, *Open with VS Code / Cursor / Xcode*.
  - **Timeline Commits**: *Copy Commit Hash*, *Copy Commit Message*, author details.
  - **Dashboard Terminal**: *Copy Last Output*, *Copy All Output*, *Clear Terminal*.
- **Finder Drag-and-Drop Integration**: Drag any repository folder from macOS Finder directly into OmniSync to auto-fill, scan, or switch active workspaces.
- **macOS Dock Menu**: Quick actions from the Dock icon (*New Workspace...*, *Switch Workspace...*, *Toggle Dev Server*, and dynamic *Recent Workspaces* submenu).
- **macOS Dynamic Theme Synchronization**: Automatic detection and real-time synchronization with macOS Dark and Light mode (`nativeTheme.on("updated")`).
- **Appearance Settings**: Interface Theme selector (`System (Follows macOS)`, `Dark`, `Light`) and accent color picker with instant live preview.
- **Native Window-Attached Sheet Dialogs**: Replaced all unstyled `window.alert()` / `window.confirm()` calls with native macOS sheets attached directly to the window chrome.
- **macOS Outline View Keyboard Navigation**: Arrow keys (`↑`, `↓`, `→` expand/step into, `←` collapse/step out) and `Enter`/`Space` in the virtualized file tree.
- **Dynamic AppKit Window Titles**: Dynamic window titles reflecting the active workspace and checked-out Git branch (`OmniSync — <WorkspaceName> (<Branch>)`).
- **Liquid Glass Vibrancy**: Native macOS `vibrancy: "under-window"` with translucent blurred materials (`backdrop-filter: blur(24px)`) across header, sidebar, and container frames.

### Changed
- **Apple San Francisco Typography**: Prioritized Apple's native San Francisco font stack (`-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display"`) and SF Mono across all views, aligned to macOS desktop baseline sizing (13px body text).
- **Refined Light Mode Palette**: Light mode color tokens re-architected for macOS design parity with `#f6f8fa` header and high-contrast surfaces.
- **Restored Native Overlay Scrollbars**: Removed artificial global scrollbar suppression in favor of macOS auto-hiding overlay scrollbars.
- **Unified 48px Header Chrome**: Merged custom titlebar drag regions into a single 48px header with 100px leading clearance for traffic light controls.
- **Instant Launch**: Removed artificial splash screen delay and configured Product Tour for on-demand launch.

### Fixed
- Header text colliding with macOS window traffic light controls.
- In-app browser alerts locking the main thread during destructive actions.

## 0.4b

### Added
- Remote branches listed after clone (local + remote-tracking), with checkout that creates a tracking branch
- Collaboration feed tags every commit with all branches that contain it
- Workspace-scoped Git settings inside an open workspace; global Git defaults only from the select-workspace Settings page
- GitHub Releases and Deployments in Environment Diagnostics Project Specifications (when the repo has them)
- Clickable Dependencies Check tile with installed/missing package list
- Project description fallback from GitHub repo description, then README
- Setup-page developer tools prompt for Node.js, Git, and GitHub CLI with in-app install
- Setup-page loading state while the workspace launcher bootstraps
- Branded macOS DMG installer window (custom background, drag-to-Applications layout)
- Windows NSIS installer (`.exe`) with desktop and Start Menu shortcuts, plus a custom install-directory option
- npm availability and `engines` compatibility checks in Environment Diagnostics
- Platform-aware terminal shell preference: PowerShell / Command Prompt / Git Bash on Windows; zsh / bash / fish / sh on macOS
- Bundled GitHub OAuth client ID so Device Flow works without configuring a custom OAuth app

### Fixed
- Remote-only branches (e.g. `dev`) missing from branch pickers after clone
- Deleting a non-active workspace sending the app back to workspace selection
- Settings panel failing to render when opened from the dashboard
- Tools prompt falsely reporting Node/Git/gh as missing when already installed
- Calendar details panel instructional placeholder text
- macOS About OmniSync showing a stale build version (`0.1.0`) next to `0.4b`
- DevTools prompt missing installed tools on Windows due to path resolution
- Git clone path handling and cleanup when a clone fails mid-stream
- Electron DMGs ballooning in size because prior `dist/` builds were nested into the standalone package
- Packaged Electron apps returning API 500s because Next.js server runtimes were missing from the standalone build

### Changed
- Dependencies status badge copy (“Dependencies clean” instead of `node_modules`)
- Removed status indicator dot next to Environment Diagnostics title
- Git identity and sync behavior copy clarified for global vs per-workspace settings
- Standalone packaging prunes build artifacts and non-runtime files for leaner installers
- Dashboard terminal uses the selected shell for prompts and free-form commands


## 0.3b

### Added
- Dashboard terminal with live output from diagnostics, git, and runner ops, plus manual command entry
- Contribution heatmap on the Timeline view
- Image previews in CodeViewer (PNG, GIF, JPG, WebP, BMP, ICO, SVG, AVIF)
- Runner prepare/build step before start (default `npm run build`)
- Isolated workspace child process env (`buildWorkspaceChildEnv`)

### Fixed
- PORT env leak into other Next.js apps during development
- Workspace child env pollution breaking `next dev` / Turbopack
- Duplicate Electron IPC handler registration on window reopen
- macOS Dock reopen racing a cold Next.js restart
- Tooltips clipping outside the viewport
- Binary/image files being read as UTF-8 text in CodeViewer

### Changed
- Electron main window lifecycle (`launchMainWindow`, restore/focus existing window)
- App port reads `NEXT_PUBLIC_OMNISYNC_PORT` only (default `47821`)
- Viewport-aware tooltip positioning


## 0.2b

### Security
- Workspace path allowlist on launch API (`resolveWorkspaceCwd`)
- File read/write size limits (2 MB) on file-content API
- Stop logging API tokens to stdout in development middleware

### Architecture
- Split dashboard into `WorkspaceView`, `DiagnosticsView`, `TimelineView`, `DashboardShell`
- Split setup wizard into step components with `useGithubOAuth` hook
- Split `globals.css` into style partials under `src/app/styles/`

### Testing & CI
- GitHub Actions workflow: lint, test, build
- API route tests for launch, file-content, middleware
- Vitest coverage configuration
- Playwright smoke test for setup page

### Cleanup
- Removed unused `enableTelemetry` setting from global settings

### UX & performance
- Sidebar tab accessibility (`role="tablist"`, `aria-selected`)
- Virtualized file tree for large repositories
- Structured logger for API routes
- Surface git branch/conflict load errors in UI

### Docs
- Added LICENSE (MIT), `.env.example`, and platform support notes
