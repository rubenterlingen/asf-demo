# Timings

Measured 2026-11-21 on main 45d8c39 (runs in rubenterlingen/asf-demo), comment → reply about 100 s:
- Webhook → router run created: 6–9 s (includes the receiver; 👀 itself not measured, a later run swaps it for 🚀).
- Router queue 3 s, Route step 5–6 s; task created ~11 s after dispatch (runs 44824255273, 44824753847).
- Task queue 4 s; setup-node + `npm ci` ≈ 22 s (636 MB cache, 401 packages, node_modules 1.1 GB incl. 361 MB claude-code); Begin ≈ 10 s; agent ≈ 40 s to the reply (Copilot, Opus); end 4 s (plan runs 44824280037, 44824779950).
- Receiver before 👀: 3 REST calls to mint a token (`GET /app`, installation, access_tokens), one GraphQL `readSubject`, `mayDirect` per login, then 👀. After 👀: revoke, 3 more calls for an asf-demo token, then the dispatch (lib/receiver.ts:73-78).
