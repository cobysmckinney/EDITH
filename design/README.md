# Orion desktop design

Run these commands from the checkout after installing the project dependencies.

```sh
npm run build:site
npm run design:review
```

Open the **Orion.html** path printed at the end. Each run writes a new file in a temporary folder. Copy it elsewhere if you want to keep it. It opens offline with no server or installed app.

Use the screen selector or the left and right arrows to step through the bot workspace, Settings, schedules, profiles, collaboration and the browser. Switch themes and zoom in to inspect details. When zoomed, the arrow keys pan the focused image. Append a fragment such as `#appearance`, `#color` or `#working` to open a specific example.

The gallery shows snapshots of the real renderer with the original animated SVG avatars. The controls inside each snapshot are illustrative. Run `npm run test:a11y` to exercise the live controls. Both commands load the built demo in an isolated, offline window using sample profiles and events. They never open a personal profile, read an account or take a screenshot of your desktop.

- [Original Orion logo](orion.png)
- [Tool and feature review](orion-tool-review.md)
- [Earlier design studies](ui27/README.md)
