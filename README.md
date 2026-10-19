# NAYOMS IMPORTATION Full-Stack App

## Run locally

```bash
npm start
```

Open http://localhost:3000

When both `MONGODB_URI` and `NETLIFY_DB_URL` are unset outside production, the app uses local JSON files for development and tests. Production startup requires MongoDB or Netlify Database.

## Customer accounts and password resets

Customers can create an account with a phone number and password without an OTP. If they forget their password, they submit their name, phone number, and an optional note in the password reset form. The request appears in the admin dashboard under **Password Resets**.

After the admin approves a request, the system sends a one-time, six-digit password reset code to the customer's WhatsApp number using the WhatsApp Business Cloud API. The customer enters the code and a new password on the reset form. Codes expire after 10 minutes, allow at most five attempts, and can only be used once. Passwords are stored as salted PBKDF2 hashes, and account sessions use an HttpOnly cookie.

### WhatsApp configuration

Configure these environment variables on the server:

- `WHATSAPP_PHONE_NUMBER_ID` = your WhatsApp Business phone number ID
- `WHATSAPP_ACCESS_TOKEN` = a server-side WhatsApp Cloud API access token
- `WHATSAPP_RESET_TEMPLATE_NAME` = approved WhatsApp template name (defaults to `nayoms_password_reset`)
- `WHATSAPP_RESET_TEMPLATE_LANGUAGE` = approved template language code (defaults to `en`)
- `WHATSAPP_GRAPH_API_VERSION` = Graph API version (defaults to `v23.0`)

Create and get Meta's approval for a WhatsApp message template named `nayoms_password_reset` (or set the matching configured name). It must contain one body text variable (`{{1}}`) for the code, for example: “Your NAYOMS password reset code is {{1}}. It expires in 10 minutes.” WhatsApp Cloud API credentials and an approved template are required for admin approval to deliver a code. If delivery is not configured or fails, the request stays pending and the customer is not given a reset code.

## Database and Netlify deployment

Set `MONGODB_URI` in the hosting provider. `MONGODB_DB_NAME` is optional and defaults to `nayoms_importation`. On first connection, existing products, orders, and customer accounts are imported from matching `data/*.json` files if their MongoDB collections are empty. The import is recorded in MongoDB's `migrations` collection. Keep a backup of the JSON files until the import is verified.

The admin dashboard and management APIs require a server-side admin session. Set `NAYOMS_ADMIN_PASSWORD` to a private password of at least 10 characters. It is never embedded in the storefront.

The storefront API runs as a Netlify Function in `netlify/functions/api.js`. The root `_redirects` file forwards `/api/*` requests to that function, and `netlify.toml` configures the function directory. The function supports Netlify Database through `NETLIFY_DB_URL` or MongoDB through `MONGODB_URI`; either database is required so customer accounts, sessions, products, orders, and password-reset codes persist across invocations.

Deploy the repository to Netlify and configure these environment variables in the Netlify site settings:

- Netlify Database = provision from the site's **Data & storage > Database** page; Netlify provides `NETLIFY_DB_URL` to Functions automatically
- `MONGODB_URI` = MongoDB connection string (optional alternative to Netlify Database)
- `MONGODB_DB_NAME` = database name (optional; defaults to `nayoms_importation`)
- `NAYOMS_ADMIN_PASSWORD` = private admin password of at least 10 characters (required)
- `WHATSAPP_PHONE_NUMBER_ID` and `WHATSAPP_ACCESS_TOKEN` = WhatsApp Cloud API credentials (optional; required to deliver password-reset codes)

### Runtime settings

- Node.js version: 18+
- Netlify Functions directory: `netlify/functions`
- Production requires Netlify Database or `MONGODB_URI`, plus `NAYOMS_ADMIN_PASSWORD`; WhatsApp credentials are required to deliver reset codes.
