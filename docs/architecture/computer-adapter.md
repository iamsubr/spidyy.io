# ComputerAdapter

`runtime/src/computer/desktop/computerAdapter.ts` is the only OS-facing interface engines use.

## macOS (implemented)

| Capability | Mechanism | Permission |
|---|---|---|
| Screenshot | `screencapture -x` + `sips` downscale | Screen Recording |
| Apps / frontmost / windows | `NSWorkspace`, `CGWindowListCopyWindowInfo` (helper) | none (titles need Screen Recording) |
| Accessibility tree, press, set value | `AXUIElement` traversal with stable DFS indices (helper) | Accessibility |
| Mouse / keyboard | `CGEvent` (helper) | Accessibility |
| Launch / open | `open -a` (app names validated) | none |
| Video frames | `AVAssetImageGenerator` (helper) | none |

ScreenCaptureKit would allow window-level streaming; the current implementation uses `screencapture` snapshots after each desktop action, which is simpler and sufficient for verification.

## Windows (planned)

Implement `WindowsAdapter` with a small .NET helper exposing the same JSON commands:
UI Automation (`IUIAutomation`, `TreeWalker` with stable indices, `InvokePattern`, `ValuePattern`), `SendInput` for keyboard/mouse,
`Windows.Graphics.Capture` for screenshots, `EnumWindows` for windows, `Media Foundation` for frames. Until then `UnsupportedAdapter` reports desktop control as unavailable and browser/file features keep working.
