# OpenDesign

OpenDesign turns a brief into a design you can edit. Describe a prototype, invitation or slide deck, review the assistant’s plan, then ask it to create the files. The conversation and preview stay together in the project.

## Create your first design

1. Open OpenDesign in Nimi Home. In Settings, open **Nimi AI** and choose a text model that supports tools. Save the selection. Image, video, speech, music and sound effects use their own model selections.
2. From Home, describe the design and choose **Run**. If the assistant proposes a plan, confirm it in the conversation. Ask for a specific file such as `index.html`.
3. Open the file under **Design files**. Request changes in the conversation or use **Export → Standalone HTML** to take a copy with you.

The hosted companion connects to OpenDesign on your primary PC. Keep the desktop app running, sign in to the browser with your Nimi account and approve the workspace connection in Home. The companion works with personal managed projects. It can submit a brief, show the conversation, preview a static page or media file and download the original. Use the desktop workspace for scripted previews and multi-file designs. A public source approval is required before this edition can be used from the hosted site.

## Your projects and models

The desktop app stores project files, chat history and SQLite data on the primary PC, under the operating system’s application data directory in `OpenDesign Nimi/workspaces`. It keeps a workspace identifier in Nimi storage. Development registrations and installed apps have separate identities and may open different workspaces. To reopen development data, resume the same registration. Imported folders and exported files remain at the locations you select.

Nimi uses the model route you select. A cloud model can receive the brief, relevant project context and tool results, and its provider may charge for generation. External coding-agent logins from the upstream edition do not carry over. Business sharing and collaboration have separate account and privacy settings. Review **Settings → Privacy** before sharing usage information or conversation content.

Sound effects need a Runtime that supports sound effect generation and a configured compatible model. The Windows development build has exported standalone HTML, previewed a three-page slide deck and played a generated Chinese narration. On Windows the installed app needs the Nimi service supplied with the installed desktop product. A source-development host alone can launch the window while AI access remains unavailable.

OpenDesign is based on the work of the Open Design contributors and is licensed under Apache 2.0. [Project help and issues](https://github.com/nimiplatform/open-design/issues)
