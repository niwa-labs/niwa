# @niwa-labs/web

The web surface: serves the cockpit and its client modules and forwards calls to the host.

## Sandboxed app documents

The trusted page at `/a/<id>/` loads its child only after binding the MessagePort
listener. Each browser load needs an authenticated GET to
`/a/_/frame/<nonce>` under the same mount prefix. Route it to the same web
handler. The URL is single-use, expires after 30 seconds and is bound to the
viewer's ID, kind and owner flag. The child has an opaque origin. Its HTTP
response includes sandbox allow-scripts, exact script hashes, no-store and
frame-ancestors self. Preserve the CSP even when proxying the response.
The parent keeps its own self-only script policy.

`window.niwa.workflows.start(name, args)` accepts a local name and workflow
input. The broker supplies the bound app ID, head, generation, workflow ID
and workflow version to `app.workflow.start`. After a release change, reopen
the app before starting another run. A label never establishes app ownership.
The broker rejects generic calls to the launch and provenance actions. The
files endpoint checks access to the exact active app on every request.

For a multi-user mount pass a scoped api from authenticate on each request.
Non-owner requests without a scoped api receive 403.
Return the same identity across the wrapper, child and broker calls. Include
the allowed action names when supplying viewer.actions. Non-owners cannot
use a fallback owner connection to read initiative views. The Apps provider
must return the selected version's approval status in app.get with versions
and versionDigest. Removed and unapproved releases do not load.

The wrapper revalidates idle views and unloads the sandbox and private title
when the viewer, grant, or app access changes. An embedded wrapper also
notifies its same-origin host so it can clear cached app metadata. Hosts
whose domain policies can change independently of the Niwa client grant and
allowed actions should rotate viewer.accessRevision when that policy changes.
Use an opaque revision that contains no sensitive information.

Run bun test packages/web to check the gateway, one-time fetch, broker and
embedded mount. A real browser check should also confirm that the child
uses window.niwa and reaches the rendered state before inspecting app reports.

### App appearance

The trusted wrapper reads the same niwa.cockpit.theme preference as Cockpit
without writing it. A same-origin embedded host can set data-theme on its
root. Changes to the host root or a preference change from another document
are forwarded on the existing MessagePort. An app can use the provided CSS
tokens or window.niwa.ui.theme() and window.niwa.ui.onTheme(listener).
Personal initiative apps, development, and any IDs listed in `compactAppIds`
use compact host chrome and default to dark. Other standalone apps retain
standard chrome and their system fallback. A stored light choice takes
precedence over the default. The palette applies only to the Apps surface.
