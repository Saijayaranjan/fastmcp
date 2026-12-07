# Fast MCP console

The first screen answers three questions in order. Which project is open? Which endpoint can I copy? What access will that connection grant?

## Composition

The header carries a compact lightning mark, tool search and setup help. The workspace name anchors the page. A full-width graphite console pairs the masked endpoint with a diagram of its route from the workspace through the selected transport to a client. A solid lime line means the selected endpoint is available to copy. It does not indicate a connected client. The activity section reports actual sessions.

Folder selection and permission controls sit together below the console. The tool catalog and history expand in a full-width activity area. On a phone the route sits below the copy controls, and the two settings panels stack.

## Materials and interaction

- Use the system sans-serif stack for the interface and system monospace for endpoints, schemas, paths and route labels. The app loads no remote font files.
- Light appearance uses cool gray behind white panels. Dark appearance uses neutral graphite surfaces. Lime identifies the connection action and selected transport in the diagram. Error messages have their own red treatment.
- Use compact segmented controls for endpoint scope, switches for permissions, and native dialogs for setup and access confirmation. Reveal is explicit. Copying a pairing code keeps the value off screen.
- Find tool and the slash shortcut both open the catalog and focus its search field. Focus rings, native keyboard behavior and reduced-motion support apply throughout.
