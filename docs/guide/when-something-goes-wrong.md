# When something goes wrong

Most problems are a task that went the wrong way, a model service that does not answer, or a website that changed. Here is what to try, in order.

## A task goes the wrong way

- Tell Wingman while it works: a message sent during a task is a correction it applies before its next step.
- **Stop** in the chat's header ends the task. Stopping does not undo a step that already ran; ask Wingman to check what it did, or see [Undo something](undo-something.md).

## A request failed

When a reply ends with an error, **Try again** repeats the request. If it keeps failing:

- Open Settings, AI model and check the connection: the service may be down, the key may have changed, or a usage limit may have been reached. When a service reports a usage limit, Wingman pauses it until the limit resets and uses another one you have connected.
- Try another model from the model picker beside Send.

## A website does not work

Open the Browser panel and look at the page: it may want a sign-in, a code or a cookie banner closed. Do it, then tell Wingman to carry on. See [Have Wingman use a website](use-a-website.md).

## Wingman closed or a part of the window failed

Wingman starts again where it was, and says so once. A part of the window that hit an error shows **Reload view**; the rest keeps working.

## Debug packs

When something fails, Wingman saves a debug pack on this computer: what was running, the error and recent events. It leaves out your conversations, page content, keys, passwords and what tools were asked to do. Find the packs under **Activity and diagnostics** in the chat's ⋯ menu, where each can be copied or opened. Nothing is sent anywhere: a pack is there for you, or for someone you choose to give it to.

The reference is in [Troubleshooting](../troubleshooting.md).
