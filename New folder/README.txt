PanuAi Astra 1.0 - online website edition
=========================================
Chat and pictures run on Cloudflare Workers AI (no Claude). Sign-in uses Google.

Never stopped by limits
- If the online service is busy, you are offline, or a limit is reached, PanuAi
  switches to the on-device AI automatically (people download it once from the
  profile menu: "Download offline AI").
- Profile menu > "On-device AI first: on" answers from the device itself, so no
  server limit can ever stop a person.
- Making pictures needs the online service, so it still has the daily limit.

Settings you must add on your host (for example Render > Environment)
  GOOGLE_CLIENT_ID          from Google Cloud (OAuth client ID, type Web application)
  SESSION_SECRET            any long random text
  CLOUDFLARE_ACCOUNT_ID     from your Cloudflare dashboard
  CLOUDFLARE_API_TOKEN      a Cloudflare token with Workers AI permission

Optional
  RATE_PER_MIN, MAX_DAILY_REQUESTS, IMAGE_PER_MIN, MAX_DAILY_IMAGES  (your limits)

Host settings: Language Node, Build command: npm install, Start command: npm start
To update the site later, upload the changed files to GitHub with the same names.
