import assert from 'node:assert'
process.env.VITE_FIREBASE_PROJECT_ID='nk-trader'
const { handleOwnTradeProxy, validateOwnTradeProxyBody } = await import('../api/own-trade.js')
const data={uid:'u1',tradeId:'pos_1_ab',status:'OPEN',createdAt:1,expiresAt:2,updatedAt:1,record:{id:'pos_1_ab',userId:'u1',symbol:'USD/BDT (OTC)',direction:'UP',amountUsd:1,priceUsd:122.55,status:'OPEN',createdAt:1,expiresAt:2,accountMode:'real'},position:{id:'pos_1_ab',userId:'u1',symbol:'USD/BDT (OTC)',direction:'UP',entryPriceUsd:122.55,amountUsd:1,status:'OPEN',createdAt:1,expiresAt:2,accountMode:'real'}}
assert.equal(validateOwnTradeProxyBody({uid:'u1',tradeId:'pos_1_ab',data}),null)
assert.equal(validateOwnTradeProxyBody({uid:'u2',tradeId:'pos_1_ab',data}),'invalid-argument')
assert.equal(validateOwnTradeProxyBody({uid:'u1',tradeId:'pos_1_ab',data:{...data,evil:1}}),'invalid-argument')
const req=(method,body,auth=true)=>new Request('https://x/api/own-trade',{method,headers:auth?{Authorization:'Bearer '+'t'.repeat(30)}:{},body:body?JSON.stringify(body):undefined})
assert.equal((await handleOwnTradeProxy(req('GET'))).status,405)
assert.equal((await handleOwnTradeProxy(req('POST',{uid:'u1',tradeId:'pos_1_ab',data},false))).status,401)
let calls=[]
const fetchOk=async(url,opts)=>{calls.push([url,opts?.method]);return new Response(JSON.stringify({fields:{}}),{status:200})}
let res=await handleOwnTradeProxy(req('POST',{uid:'u1',tradeId:'pos_1_ab',data}),fetchOk)
assert.equal(res.status,200); assert.ok(calls.some(c=>c[1]==='PATCH'&&c[0].includes('/users/u1/trades/pos_1_ab')))
// stale OPEN never downgrades CLOSED
calls=[]
const fetchClosed=async(url,opts)=>{calls.push(opts?.method);return new Response(JSON.stringify({fields:{status:{stringValue:'CLOSED'}}}),{status:200})}
res=await handleOwnTradeProxy(req('POST',{uid:'u1',tradeId:'pos_1_ab',data}),fetchClosed)
assert.equal(res.status,200); assert.ok(!calls.includes('PATCH'))
console.log('own-trade-proxy ok')
