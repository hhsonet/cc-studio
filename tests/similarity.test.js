'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { tokenize, comparePairs, sharedLines } = require('../lib/similarity');

const ORIGINAL = `#include <stdio.h>
int main(void) {
    int n, arr[100];
    scanf("%d", &n);
    for (int i = 0; i < n; i++) scanf("%d", &arr[i]);
    // bubble sort
    for (int i = 0; i < n - 1; i++)
        for (int j = 0; j < n - 1 - i; j++)
            if (arr[j] > arr[j + 1]) { int t = arr[j]; arr[j] = arr[j + 1]; arr[j + 1] = t; }
    int best = 0, run = 1;
    for (int i = 1; i < n; i++) { if (arr[i] == arr[i-1]) run++; else run = 1; if (run > best) best = run; }
    printf("%d %d\\n", arr[0], best);
    return 0;
}`;
// The same program with every name changed, different layout and comments.
const RENAMED = `#include <stdio.h>

int main(void)
{
  int count, nums[100];   /* my array */
  scanf("%d", &count);
  for (int k = 0; k < count; k++)
    scanf("%d", &nums[k]);
  for (int a = 0; a < count - 1; a++)
    for (int b = 0; b < count - 1 - a; b++)
      if (nums[b] > nums[b + 1]) {
        int tmp = nums[b];
        nums[b] = nums[b + 1];
        nums[b + 1] = tmp;
      }
  int longest = 0, cur = 1;
  for (int k = 1; k < count; k++) { if (nums[k] == nums[k-1]) cur++; else cur = 1; if (cur > longest) longest = cur; }
  printf("%d %d\\n", nums[0], longest);
  return 0;
}`;
// A different solution to the same task.
const OWN = `#include <stdio.h>
#include <stdlib.h>
static int cmp(const void *x, const void *y) { return *(const int*)x - *(const int*)y; }
int main(void) {
    int n; if (scanf("%d", &n) != 1) return 1;
    int *v = malloc(n * sizeof *v);
    for (int i = 0; i < n; ++i) scanf("%d", v + i);
    qsort(v, n, sizeof *v, cmp);
    int longest = 1;
    int i = 0;
    while (i < n) { int j = i; while (j < n && v[j] == v[i]) j++; if (j - i > longest) longest = j - i; i = j; }
    printf("%d %d\\n", v[0], longest);
    free(v);
    return 0;
}`;

test('names, numbers, strings, comments and #include lines do not count', () => {
  const t = tokenize('#include <stdio.h>\nint total = 42; // x\n/* y\n z */ printf("hi %d", total);').map((x) => x.t);
  assert.deepEqual(t, ['int', 'V', '=', 'N', ';', 'printf', '(', 'S', ',', 'V', ')', ';']);
  assert.equal(tokenize('a\n/* 1\n2 */\nb').find((x) => x.t === 'V' && x.line === 4).line, 4); // comments keep line numbers
});

test('a renamed copy scores high; a different solution does not', () => {
  const pairs = comparePairs([{ key: 'orig', code: ORIGINAL }, { key: 'copy', code: RENAMED }, { key: 'own', code: OWN }], '', { minScore: 0 });
  const score = (a, b) => pairs.find((p) => (p.a === a && p.b === b) || (p.a === b && p.b === a)).score;
  assert.ok(score('orig', 'copy') >= 0.9);
  assert.ok(score('orig', 'own') < 0.4);
  assert.equal(pairs[0].score, score('orig', 'copy')); // most alike first
  assert.ok(comparePairs([{ key: 'orig', code: ORIGINAL }, { key: 'own', code: OWN }]).length === 0); // below 40%: not listed
});

test('the starter code and tiny answers are not counted as copying', () => {
  // Two students who only added a line to the same long starter.
  const starter = ORIGINAL.replace('    return 0;\n}', '');
  const one = `${starter}    return 0;\n}`;
  const two = `${starter}    puts("done");\n    return 0;\n}`;
  assert.deepEqual(comparePairs([{ key: 'a', code: one }, { key: 'b', code: two }], starter), []);
  assert.deepEqual(comparePairs([{ key: 'a', code: 'int main(){return 0;}' }, { key: 'b', code: 'int main(){return 0;}' }]), []);
});

test('lines most of the class wrote are left out', () => {
  // Five people share a common prefix; only two of them also share the rest.
  const answers = ['a', 'b', 'c', 'd', 'e'].map((key, i) => ({ key, code: `${ORIGINAL.split('// bubble sort')[0]}\n${i < 2 ? RENAMED.split('nums[k]);')[1] : OWN.split('qsort')[1]}` }));
  const pairs = comparePairs(answers, '', { minScore: 0 });
  const top = pairs[0];
  assert.deepEqual([top.a, top.b].sort(), ['a', 'b']);
  assert.ok(pairs.filter((p) => p.score >= 0.4).every((p) => [p.a, p.b].sort().join() === 'a,b'));
});

test('shared lines point at the copied part on both sides', () => {
  const { a, b } = sharedLines(ORIGINAL, RENAMED);
  assert.ok(a.includes(9)); // the swap
  assert.ok(b.includes(13));
  assert.ok(!a.includes(1)); // #include is ignored
});
