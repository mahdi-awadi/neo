import {test,expect} from 'bun:test';
import {openLedger} from '../src/engine/ledger';
test('indexed order identity remains exact beyond recent page and preserves canonical folder/source',()=>{
 const ledger=openLedger(':memory:');const old={id:'old',folder:'/canonical',source:'neo' as const,task:'start',chatId:17,createdAt:1};ledger.recordOrder(old);
 for(let i=0;i<30;i++)ledger.recordOrder({...old,id:`new-${i}`,folder:'/elsewhere',source:'customer',createdAt:i+2});
 expect(ledger.listRecent().some(o=>o.id==='old')).toBe(false);
 expect(ledger.orderById('old')).toEqual(old);expect(ledger.orderById('new-29')).toMatchObject({folder:'/elsewhere',source:'customer'});expect(ledger.orderById('missing')).toBeUndefined();
});
