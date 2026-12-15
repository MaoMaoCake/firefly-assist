import { openDB } from 'idb';
export type Account = { id: string; attributes: { name: string; type: string; currency_code: string; currency_decimal_places?: number; current_balance?: string; liability_direction?: string | null; notes?: string | null; active: boolean } };
export type Config = { url: string; token: string; cash: string; reportCard?: string };
export type Leg = { payload: Record<string, unknown>; done: boolean; uncertain?: boolean };
export type Operation = { id: string; instance: string; name: string; amount: string; legs: Leg[]; error?: string };
const marker = /\[firefly-assist\]\s*([\s\S]*?)\s*\[\/firefly-assist\]/;
export type CardAccounts = { primary: string; ids: string[] };
export function cardAccounts(notes: string | null | undefined = ''): CardAccounts {
 const m = (notes || '').match(marker);
 if (!m) return { primary: '', ids: [] };
 const data = JSON.parse(m[1]);
 if (data.version !== 1) throw new Error('Unsupported account metadata version');
 const primary = typeof data.linked_asset_account_id === 'string' ? data.linked_asset_account_id : '';
 const ids = Array.isArray(data.linked_asset_account_ids) ? data.linked_asset_account_ids : [];
 if (ids.some((id: unknown) => typeof id !== 'string')) throw new Error('Invalid linked savings account metadata');
 return { primary, ids: [...new Set([primary, ...ids].filter(Boolean))] };
}
export function link(notes: string | null | undefined = ''): string { return cardAccounts(notes).primary; }
export function linkedAccountsNotes(notes: string, primary: string, ids: string[]) {
 cardAccounts(notes);
 if (!primary || !ids.includes(primary) || new Set(ids).size !== ids.length || ids.some(id => !id)) throw new Error('Select a primary account included in linked savings accounts.');
 const block = `[firefly-assist]\n${JSON.stringify({version: 1, linked_asset_account_id: primary, linked_asset_account_ids: ids})}\n[/firefly-assist]`;
 return marker.test(notes) ? notes.replace(marker, block) : `${notes}${notes ? '\n\n' : ''}${block}`;
}
export function linkedNotes(notes: string, id: string) { return linkedAccountsNotes(notes, id, [id]); }
export function isReserveAccount(a: Account): boolean { return a.attributes.type === 'asset' || (['liability', 'liabilities'].includes(a.attributes.type) && a.attributes.liability_direction === 'credit'); }
export function reserveBalance(a: Account): number { const value = Number(a.attributes.current_balance); return a.attributes.type === 'asset' ? value : Math.abs(value); }
export type CardReport = { card: Account; accounts: Account[]; outstanding: number; reserved: number; difference: number; missing: string[] };
export function reconcileCards(all: Account[]): CardReport[] {
 return all.filter(a => ['liabilities','liability'].includes(a.attributes.type) && a.attributes.liability_direction !== 'credit').flatMap(card => {
  const mapping = cardAccounts(card.attributes.notes);
  if (!mapping.ids.length) return [];
  const savings: Account[] = [], missing: string[] = [];
  for (const id of mapping.ids) {
   const account = all.find(a => a.id === id && isReserveAccount(a) && a.attributes.currency_code === card.attributes.currency_code);
   if (!account || account.attributes.current_balance === undefined || !Number.isFinite(Number(account.attributes.current_balance))) missing.push(id);
   else savings.push(account);
  }
  const cardBalance = Number(card.attributes.current_balance);
  if (card.attributes.current_balance === undefined || !Number.isFinite(cardBalance)) missing.push('Card balance unavailable');
  const outstanding = Math.abs(cardBalance);
  const reserved = savings.reduce((sum, a) => sum + reserveBalance(a), 0);
  return [{card, accounts:savings, outstanding, reserved, difference:reserved-outstanding, missing}];
 });
}
const db = () => openDB('firefly-assist', 1, { upgrade(db) { db.createObjectStore('settings'); db.createObjectStore('queue', { keyPath: 'id' }); } });
export async function get<T>(key: string): Promise<T | undefined> { return (await db()).get('settings', key); }
export async function set(key: string, value: unknown) { return (await db()).put('settings', value, key); }
export async function queue(): Promise<Operation[]> { return (await db()).getAll('queue'); }
export async function save(op: Operation) { await (await db()).put('queue', op); }
export async function api(c: Config, path: string, method = 'GET', body?: unknown) {
 const response = await fetch(`${c.url}/api/v1${path}`, { method, headers: { Authorization: `Bearer ${c.token}`, Accept: 'application/json', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(25000) });
 if (!response.ok) throw new Error(`Firefly ${response.status}: ${ (await response.text()).slice(0, 350) }`);
 return response.json();
}
export async function accounts(c: Config) { const result: Account[] = []; for(let page=1;;page++){const r = await api(c, `/accounts?limit=100&page=${page}`); result.push(...r.data); if(page >= r.meta.pagination.total_pages) break;} return result.filter(a=>a.attributes.active); }
export function create(c: Config, all: Account[], name: string, amount: string, card = '', installments = 0): Operation {
 if (!name.trim()) throw new Error('Enter a transaction name.');
 const cash = all.find(a=>a.id === c.cash);
 if (!cash || cash.attributes.type !== 'asset') throw new Error('Configure the primary cash account first.');
 const precision = cash.attributes.currency_decimal_places ?? 2;
 if (!/^\d+(\.\d+)?$/.test(amount) || !/[1-9]/.test(amount) || (amount.split('.')[1]?.length ?? 0) > precision) throw new Error(`Enter a positive amount with at most ${precision} decimal places.`);
 if (installments !== 0 && (!card || !Number.isInteger(installments) || installments < 2 || installments > 120 || minorUnits(amount,precision) < installments)) throw new Error('Choose 2–120 installments with at least one minor currency unit per payment.');
 const id = crypto.randomUUID(); const date = new Date().toISOString();
 const op: Operation = { id, instance: c.url, name: name.trim(), amount, legs: [] };
 function add(role: string, type: string, source: string, destination?: string) { op.legs.push({done:false, payload:{type, date, amount, description: op.name, currency_code: cash!.attributes.currency_code, source_id:source, ...(destination ? {destination_id:destination} : {}), external_id:`firefly-assist:${id}:${role}`, notes: JSON.stringify({ 'firefly-assist': { version:1, operation_id:id, component:role, ...(role === 'reserve' ? { transferred:false } : {}) } }) }}); }
 if (card) {
 const liability = all.find(a=>a.id===card); const reserve = all.find(a=>a.id===link(liability?.attributes.notes));
 if (!liability || !['liabilities','liability'].includes(liability.attributes.type) || !reserve || reserve.attributes.type !== 'asset' || reserve.id === cash.id) throw new Error('Choose a card linked to a separate savings asset account.');
 if ([liability,reserve].some(a=>a.attributes.currency_code !== cash.attributes.currency_code)) throw new Error('All participating accounts must use the same currency.');
 add('purchase','withdrawal',card); add('reserve','transfer',c.cash,reserve.id);
  if (installments) {
   const parsed=JSON.parse(String(op.legs[0].payload.notes));
   parsed['firefly-assist'].installments={count:installments,precision};
   op.legs[0].payload.notes=JSON.stringify(parsed);
  }
 } else add('purchase','withdrawal',c.cash);
 return op;
}
/** Record a repayment as one deposit into the configured primary cash asset. */
export function createReimbursement(c: Config, all: Account[], name: string, amount: string): Operation {
 // Reuse the purchase validator so amounts, precision and primary-account checks stay consistent.
 const op = create(c, all, name, amount);
 const leg = op.legs[0];
 const { source_id: _source, ...payload } = leg.payload;
 leg.payload = {
  ...payload,
  type: 'deposit',
  source_name: 'Reimbursement',
  destination_id: c.cash,
  external_id: `firefly-assist:${op.id}:reimbursement`,
  notes: JSON.stringify({ 'firefly-assist': { version: 1, operation_id: op.id, component: 'reimbursement' } }),
 };
 return op;
}

export async function syncOperation(c: Config, op: Operation, persist = save, request = api) {
 if(op.instance !== c.url) throw new Error('This transaction belongs to a different Firefly instance.');
 for (const leg of op.legs) {
 if(leg.done) continue;
 const r = await request(c, `/search/transactions?query=${encodeURIComponent(`external_id:"${leg.payload.external_id}"`)}&limit=100`);
 const matches = r.data.flatMap((g: any)=>g.attributes.transactions).filter((t: any)=>t.external_id === leg.payload.external_id);
 if(matches.length){ if(matches.length !== 1 || !sameTransactionNotes(matches[0].notes, leg.payload.notes)) throw new Error('Conflicting transaction metadata. Review in Firefly before retrying.'); leg.done=true; leg.uncertain=false; await persist(op); continue; }
 // An ambiguous POST must never be blindly repeated. A later retry searches again.
 if(leg.uncertain) throw new Error('Creation result is uncertain and not yet found in Firefly. Retry to check again; review in Firefly if this persists.');
 leg.uncertain=true; await persist(op);
 try { await request(c, '/transactions', 'POST', { error_if_duplicate_hash:true, apply_rules:false, fire_webhooks:false, transactions:[leg.payload] }); }
 catch(e) { if(e instanceof Error && /^Firefly (400|401|403|404|422):/.test(e.message)) {leg.uncertain=false; await persist(op);} throw e; }
 leg.done=true; leg.uncertain=false; await persist(op);
 }
}
export async function sync(c: Config, background = false) {
 if (!navigator.locks) throw new Error('This browser does not support safe queue locking. Use a current browser.');
 await navigator.locks.request('firefly-assist-sync', async()=>{
  const stored = await get<Config>('config');
  if (!stored || stored.url !== c.url || stored.token !== c.token) return;
  let retry = false;
  for(const op of await queue()) {
   if(op.legs.every(l=>l.done)) continue;
   try{await syncOperation(c,op); op.error=undefined;}
   catch(e){
    op.error=String(e);
    // Network, timeout, rate limit and server failures should reschedule the worker.
    // Ambiguous POSTs remain protected by syncOperation's external-ID lookup.
    if (e instanceof TypeError || (e instanceof Error && (['TimeoutError','AbortError','NetworkError'].includes(e.name) || /^Firefly (408|429|5\d\d):/.test(e.message) || op.legs.some(l=>l.uncertain)))) retry=true;
   }
   await save(op);
  }
  if(background && retry) throw new Error('Queue requires another sync attempt.');
 });
}

export type ReserveTransfer = { groupId: string; journalId: string; description: string; amount: string; currency: string; date: string; source: string; destination: string; legacy: boolean };
export function transactionMetadata(notes: unknown) {
 if(typeof notes !== 'string') return null;
 try { const data=JSON.parse(notes); const meta=data?.['firefly-assist'];
 if(meta?.version !== 1 || typeof meta.operation_id !== 'string' || !['purchase','reserve','reimbursement','card-repayment'].includes(meta.component)) return null;
 return { data, meta };
 } catch { return null; }
}
export function sameTransactionNotes(actual: unknown, expected: unknown) {
 if(actual === expected) return true;
 const a=transactionMetadata(actual), b=transactionMetadata(expected);
 if(!a || !b || a.meta.component !== 'reserve' || b.meta.component !== 'reserve') return false;
 // Completion is mutable; operation identity must still match during reconciliation.
 for(const entry of [a,b]) {if(entry.meta.transferred !== undefined && typeof entry.meta.transferred !== 'boolean') return false; delete entry.meta.transferred;}
 return JSON.stringify(a.data) === JSON.stringify(b.data);
}
// Cache is scoped to the Firefly URL and a SHA-256 fingerprint of the PAT.
export async function transferCacheKey(c: Config): Promise<string> {
 const bytes = new TextEncoder().encode(`${c.url}\0${c.token}`);
 const digest = await crypto.subtle.digest('SHA-256', bytes);
 return 'transfers:' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
export type TransferSnapshot = { items: ReserveTransfer[]; updatedAt: number };
export async function cachedTransfers(c: Config): Promise<TransferSnapshot | undefined> {
 return get<TransferSnapshot>(await transferCacheKey(c));
}
export async function saveTransfersCache(c: Config, items: ReserveTransfer[]): Promise<void> {
 await set(await transferCacheKey(c), { items, updatedAt: Date.now() } satisfies TransferSnapshot);
}
export async function removeCachedTransfer(c: Config, item: ReserveTransfer): Promise<void> {
 const cached = await cachedTransfers(c);
 if (!cached) return;
 await saveTransfersCache(c, cached.items.filter(t => t.groupId !== item.groupId || t.journalId !== item.journalId));
}
export async function untransferred(c: Config, request = api): Promise<ReserveTransfer[]> {
 const result: ReserveTransfer[] = [];
 function collect(r: any) {
  for (const group of r.data) for (const t of group.attributes.transactions) {
   const parsed = transactionMetadata(t.notes);
   if (t.type !== 'transfer' || parsed?.meta.component !== 'reserve' || (parsed.meta.transferred !== false && parsed.meta.transferred !== undefined)) continue;
   result.push({groupId:group.id,journalId:t.transaction_journal_id,description:t.description,amount:t.amount,currency:t.currency_code,date:t.date,source:t.source_name,destination:t.destination_name,legacy:parsed.meta.transferred === undefined});
  }
 }
 const first = await request(c, '/transactions?type=transfer&limit=100&page=1');
 collect(first);
 const pages = first.meta?.pagination?.total_pages ?? 1;
 // Bounded parallel fetches preserve pagination order while reducing latency.
 for (let start = 2; start <= pages; start += 4) {
  const end = Math.min(pages, start + 3);
  const batch = await Promise.all(Array.from({ length: end - start + 1 }, (_, i) =>
   request(c, `/transactions?type=transfer&limit=100&page=${start+i}`)));
  for (const r of batch) collect(r);
 }
 return result;
}

export async function markTransferred(c: Config, item: ReserveTransfer, request = api) {
 // Fetch current notes first to retain other metadata and make repeated clicks safe.
 const r=await request(c,`/transactions/${item.groupId}`);
 const t=r.data.attributes.transactions.find((t: any)=>t.transaction_journal_id === item.journalId);
 const parsed=transactionMetadata(t?.notes);
 if(!t || t.type !== 'transfer' || parsed?.meta.component !== 'reserve') throw new Error('This transfer no longer has valid companion metadata. Refresh the list.');
 if(parsed.meta.transferred === true) return;
 parsed.meta.transferred=true;
 await request(c,`/transactions/${item.groupId}`,'PUT',{apply_rules:false,fire_webhooks:false,transactions:r.data.attributes.transactions.map((split: any)=>({transaction_journal_id:split.transaction_journal_id,notes:split.transaction_journal_id === item.journalId ? JSON.stringify(parsed.data) : split.notes}))});
}

export type Installment = { id:string; cardId:string; name:string; currency:string; precision:number; total:number; count:number; paid:number; next:number; remaining:number };
export function minorUnits(amount: string, precision: number): number {
 if (!Number.isInteger(precision) || precision<0 || precision>8 || !/^\d+(\.\d+)?$/.test(amount)) throw new Error('Invalid amount or currency precision.');
 const [whole,fraction='']=amount.split('.');
 if(fraction.length>precision) throw new Error('Too many decimal places.');
 const value=Number(whole+fraction.padEnd(precision,'0'));
 if(!Number.isSafeInteger(value)) throw new Error('Amount is too large.');
 return value;
}
export function installmentAmounts(total:number,count:number,paid:number) {
 const base=Math.floor(total/count), extra=total%count;
 // Distribute remainder one minor unit at a time across the last payments.
 const remainingCount=count-paid;
 const remaining=base*remainingCount+Math.min(extra,remainingCount);
 return {remaining,next:remainingCount ? base+(remainingCount<=extra?1:0):0};
}
type LedgerSplit={type:string;source_id:string;destination_id:string;amount:string;currency_code:string;description:string;notes:unknown;external_id:string;date:string};
export function deriveInstallments(transactions:LedgerSplit[]):Installment[] {
 const plans=new Map<string,Installment>();
 for(const t of transactions) {
  const m=transactionMetadata(t.notes)?.meta;
  if(t.type!=='withdrawal'||m?.component!=='purchase'||!m.installments||t.external_id!==`firefly-assist:${m.operation_id}:purchase`||plans.has(m.operation_id))continue;
  const {count,precision}=m.installments;
  if(!Number.isInteger(count)||count<2||count>120)continue;
  try {
   // Firefly may serialize decimal amounts to its storage precision (e.g. 100.010000000000).
   // Trim only insignificant fractional zeros; never round away actual fractional value.
   const amount=t.amount.includes('.')?t.amount.replace(/0+$/,'').replace(/\.$/,''):t.amount;
   const total=minorUnits(amount,precision);
   if(total<count)continue;
   plans.set(m.operation_id,{id:m.operation_id,cardId:String(t.source_id),name:t.description,currency:t.currency_code,precision,total,count,paid:0,...installmentAmounts(total,count,0)});
  }catch{/* Ignore malformed or unsupported metadata. */}
 }
 const seen=new Set<string>();
 for(const t of transactions) {
  const m=transactionMetadata(t.notes)?.meta;
  if(t.type!=='withdrawal'||m?.component!=='card-repayment'||t.external_id!==`firefly-assist:${m.operation_id}:card-repayment`||seen.has(m.operation_id)||!Array.isArray(m.installment_ids))continue;
  seen.add(m.operation_id);
  for(const id of new Set(m.installment_ids)){
   if(typeof id!=='string')continue;
   const p=plans.get(id);
   if(!p||p.cardId!==String(t.destination_id)||p.currency!==t.currency_code||p.paid>=p.count)continue;
   p.paid++; Object.assign(p,installmentAmounts(p.total,p.count,p.paid));
  }
 }
 return [...plans.values()].filter(p=>p.paid<p.count);
}
export async function loadInstallments(c:Config,request=api):Promise<Installment[]> {
 const splits:LedgerSplit[]=[];
 function collect(r:any){for(const g of r.data)for(const t of g.attributes.transactions)splits.push(t);}
 const first=await request(c,'/transactions?type=withdrawal&limit=100&page=1');collect(first);
 const pages=first.meta?.pagination?.total_pages??1;
 for(let start=2;start<=pages;start+=4){
  const batch=await Promise.all(Array.from({length:Math.min(4,pages-start+1)},(_,i)=>request(c,`/transactions?type=withdrawal&limit=100&page=${start+i}`)));
  batch.forEach(collect);
 }
 return deriveInstallments(splits);
}
export function selectedInstallmentTotal(plans:Installment[],selected:string[]):number {
 return plans.filter(p=>selected.includes(p.id)&&p.paid<p.count).reduce((sum,p)=>sum+p.next,0);
}
export function createCardRepayment(c:Config,all:Account[],cardId:string,sourceId:string,amount:string,plans:Installment[],selected:string[],allowBelowSelected=false):Operation{
 const card=all.find(a=>a.id===cardId),source=all.find(a=>a.id===sourceId);
 if(!card||!['liability','liabilities'].includes(card.attributes.type)||card.attributes.liability_direction==='credit'||!link(card.attributes.notes))throw new Error('Choose a linked credit liability.');
 if(!source||source.attributes.type!=='asset'||source.attributes.currency_code!==card.attributes.currency_code)throw new Error('Choose a same-currency asset account.');
 const precision=card.attributes.currency_decimal_places??2;
 const units=minorUnits(amount,precision);
 if(units<=0)throw new Error('Enter a positive repayment amount.');
 if(new Set(selected).size!==selected.length)throw new Error('Duplicate installment selection.');
 for(const id of selected){
  const plan=plans.find(p=>p.id===id&&p.cardId===cardId&&p.paid<p.count&&p.currency===card.attributes.currency_code&&p.precision===precision);
  if(!plan)throw new Error('Installment list changed. Refresh and review your statement.');
 }
 // The bank's statement amount is authoritative: credits, discounts and bank rounding
 // can reduce the cash payment below the nominal sum of included installments.
 // Require an explicit override before advancing plans against a smaller statement.
 if(units<selectedInstallmentTotal(plans,selected)&&!allowBelowSelected)throw new Error('Repayment is less than the selected monthly installments.');
 const id=crypto.randomUUID(),name=card.attributes.name+' statement repayment';
 return {id,instance:c.url,name,amount,legs:[{done:false,payload:{type:'withdrawal',date:new Date().toISOString(),amount,description:name,currency_code:card.attributes.currency_code,source_id:sourceId,destination_id:cardId,external_id:`firefly-assist:${id}:card-repayment`,notes:JSON.stringify({'firefly-assist':{version:1,operation_id:id,component:'card-repayment',installment_ids:selected}})}}]};
}
