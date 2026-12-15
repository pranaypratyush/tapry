import { expect, it } from 'vitest';
import { sumEnableTerms } from '../src/pipeline.js';

it('keeps 100 terms flat and balances 101 without changing leaf order', () => {
  const terms = Array.from({ length: 101 }, (_, i) => `term${i}`);
  expect(sumEnableTerms(terms.slice(0, 100))).toBe(terms.slice(0, 100).join('+'));
  const actual = sumEnableTerms(terms);
  expect(actual).toBe('((((((term0+(term1+term2))+(term3+(term4+term5)))+((term6+(term7+term8))+(term9+(term10+term11))))+(((term12+(term13+term14))+(term15+(term16+term17)))+((term18+(term19+term20))+((term21+term22)+(term23+term24)))))+((((term25+(term26+term27))+(term28+(term29+term30)))+((term31+(term32+term33))+(term34+(term35+term36))))+(((term37+(term38+term39))+(term40+(term41+term42)))+((term43+(term44+term45))+((term46+term47)+(term48+term49))))))+(((((term50+(term51+term52))+(term53+(term54+term55)))+((term56+(term57+term58))+(term59+(term60+term61))))+(((term62+(term63+term64))+(term65+(term66+term67)))+((term68+(term69+term70))+((term71+term72)+(term73+term74)))))+((((term75+(term76+term77))+(term78+(term79+term80)))+((term81+(term82+term83))+((term84+term85)+(term86+term87))))+(((term88+(term89+term90))+(term91+(term92+term93)))+((term94+(term95+term96))+((term97+term98)+(term99+term100)))))))');
  expect(actual.match(/term\d+/g)).toEqual(terms);
});

it('keeps every 51 through 100 term expression byte-identical to its flat join', () => {
  const terms = Array.from({ length: 100 }, (_, i) => `between(t,${i * 2},${i * 2 + 1})`);
  for (let n = 51; n <= 100; n++) expect(sumEnableTerms(terms.slice(0, n)), `length ${n}`).toBe(terms.slice(0, n).join('+'));
});
