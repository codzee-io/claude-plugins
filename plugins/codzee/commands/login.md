---
description: Sign in to Codzee (opens the browser)
---

1. Call the Codzee `sign_in` tool. It opens the Codzee sign-in page in the browser.

2. If the result's `method` is `device` (nothing to paste):
   - Tell the user, in two short lines: open the `url` (the browser should already be on it),
     check the page shows the code **`user_code`**, and click **Connect**.
     The code expires in `expires_in_minutes` minutes.
     Add the `warning` line as it is: never share this code or link with anyone.
   - Then call `wait_for_sign_in` right away. Don't wait for the user to reply.
     If it returns `status: "waiting"`, call it again, until it signs in or reports an error.

3. If the result's `method` is `code`:
   - Tell the user: sign in on the page, choose the workspace, click Connect, then copy the
     sign-in code the page shows and paste it here. Show the `url` too, in case the browser
     didn't open. The code works once, for 10 minutes.
   - Wait for the user to paste the code, then call `finish_sign_in` with it.

4. When signed in, confirm the workspace and login, and show `reviews_left`.
   Never show or repeat the sign-in token.
