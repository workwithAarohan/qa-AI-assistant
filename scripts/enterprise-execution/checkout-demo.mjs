import http from "node:http";
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AEGIS Checkout Simulator</title><style>body{font:16px system-ui;background:#f4f5fa;color:#243047;max-width:680px;margin:60px auto;padding:24px}main{background:white;padding:32px;border-radius:16px}label,input,button{display:block;margin:16px 0}input,button{padding:12px;border:1px solid #bbc3d6;border-radius:8px}button{background:#6544c7;color:white}small{color:#667} [hidden]{display:none}</style><main><small>AEGIS · LOCAL SIMULATOR · NO REAL PAYMENTS</small><h1>Checkout</h1><p>One demo product · $25.00</p><label for="card-number">Sandbox card number</label><input id="card-number" value="4242424242424242" autocomplete="off"><p>Use 4000000000000002 to simulate a decline.</p><button id="pay-now">Pay $25.00</button><p id="payment-status" role="status" hidden></p><p id="payment-error" role="alert" hidden></p><p id="cart-empty" hidden>Your cart is empty</p><p id="receipt-status" hidden>Order confirmed</p></main><script>document.querySelector('#pay-now').onclick=()=>{const decline=document.querySelector('#card-number').value==='4000000000000002';const status=document.querySelector('#payment-status'),error=document.querySelector('#payment-error');status.hidden=decline;error.hidden=!decline;status.textContent=decline?'':'Payment successful';error.textContent=decline?'Payment declined':'';document.querySelector('#receipt-status').hidden=decline};</script></html>`;
http
  .createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200);
      res.end("ok");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(
      html.replace(
        "const decline=",
        `const decline=${process.env.AEGIS_CHECKOUT_REGRESSION === "true" || req.url.startsWith("/regression/")}||`,
      ),
    );
  })
  .listen(Number(process.env.AEGIS_CHECKOUT_PORT || 4001), "127.0.0.1", () =>
    console.log("Checkout simulator ready on loopback."),
  );
