# HRMS

The web application runs on Next.js with MongoDB. The Windows EXE uses the same
HRMS interface, local SQLite storage and attendance synchronization. Android
access is retired; employees should use the Windows EXE.

- [Windows installation, sync and mobile retirement](docs/native-apps.md)
- [Vercel resource usage](docs/vercel-resource-usage.md)
- [Project cleanup and retained files](docs/project-cleanup.md)

## Getting Started

Install dependencies with `npm ci`, copy `.env.example` to `.env.local` and fill
in the deployment values privately. Then run the development server:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

Local development requires Node.js 22.15 or newer. The development command uses
the operating system's trusted certificates, including certificates installed
by local network security software, while keeping TLS verification enabled.

If login reports `querySrv ECONNREFUSED`, set
`MONGODB_DNS_SERVERS=1.1.1.1,8.8.8.8` in `.env.local` and restart the development
server. This overrides DNS for MongoDB's SRV/TXT lookups; leave it unset when
your system DNS works.

Application pages and API routes live in `src/app`; shared components and
business rules live in `src/components` and `src/lib`. Vercel scheduling is
configured in `vercel.json`.

## Build and verify

```bash
npm run build
node --experimental-vm-modules --test tests/*.test.cjs tests/*.test.mjs
```

Native build commands and signing-key requirements are documented in the
[native app guide](docs/native-apps.md). Keep signing keys and private
environment files outside version control.
