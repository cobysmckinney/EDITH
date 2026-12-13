On Windows, when Wingman removed a folder that held a link to another folder
(a junction), it could also delete the files in the folder the link pointed
to. This could happen when Wingman deleted or moved a folder for you, and when
it cleaned up its own temporary, update and data folders. Wingman now removes
the link itself and leaves the folder it points to untouched.
