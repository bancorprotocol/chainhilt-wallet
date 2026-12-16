---
name: chainhilt
description: Install and configure ChainHilt's local signing wallet, show its receive address and QR code, and execute verified on-chain actions returned by ChainHilt's x402 API.
---

# ChainHilt wallet

ChainHilt's API builds unsigned on-chain actions; this local wallet MCP pays for the API calls, then signs and submits the actions.

- Before acting, read the API's usage guide with `describe_api` and `guide: true` for the current workflows. Without arguments, `describe_api` lists the routes in the API's OpenAPI document with their prices; with `path`, it returns that route's request and response schemas. It is free and signs nothing.
- Use the wallet tools for anything that needs a signature or transaction: `mcp_status`, `wallet_setup`, `wallet_balance`, `call_api` and `process_action`. If they are missing, install the wallet with `npx -y chainhilt@latest init`.
- Send API requests with `call_api`. It pays x402 charges in USDC on Base from this wallet, up to the per-call limit `mcp_status` shows; a `payment_limit` error means the user must raise the limit, not that you should retry. Go by the payment's `outcome`, not the HTTP status: one whose outcome is `unknown`, which a 402 can carry too, may have been charged and the request processed; check before repeating the request.
- If the user pays with another x402 client such as AgentCash, call `authorize_request` with the exact request and send its header through that client instead.
- Never ask for, accept or pass a private key in chat, tool arguments or commands. Send the user to `wallet_setup`, which opens a private page on their machine.
- Tell the user about any `warning` or `notice` in `mcp_status`. Never read files under `~/.chainhilt`; key backups are for the user to make.
