"""A versioned, label-free bank of text rules and a regularized challenger.

Never access checkout links. Feature screening is fitted only on the training
rows, with minimum support on both sides; immutable snapshots store the exact
selected specifications and coefficients. This is not a payment guarantee.
"""
from __future__ import annotations

from collections import Counter
from functools import lru_cache
import math
import re
import warnings
from typing import Any

import numpy as np
from sklearn.exceptions import ConvergenceWarning
from sklearn.linear_model import LogisticRegression

HEX = '0123456789abcdef'
RULE_SCHEMA = 'text-rule-bank-v1'


def build_rule_bank() -> tuple[dict[str, Any], ...]:
    rules = []

    def add(name, label, kind, **params):
        rules.append({'name': name, 'label': label, 'kind': kind, **params})

    for pos in range(32):
        for char in HEX:
            add(f'p{pos+1:02d}_eq_{char}', f'Ký tự {pos+1} = {char}', 'position', pos=pos, char=char)
    for pos in range(32):
        add(f'p{pos+1:02d}_digit', f'Ký tự {pos+1} là số', 'digit_at', pos=pos)
        for bit in range(4):
            add(f'p{pos+1:02d}_bit{bit}', f'Bit {bit} của ký tự hex {pos+1} bằng 1', 'bit_at', pos=pos, bit=bit)
    for pos in range(31):
        for kind, label in [('equal_pair', 'hai ký tự giống nhau'), ('digits_pair', 'cả hai là số'),
                            ('letters_pair', 'cả hai là chữ'), ('ascending_pair', 'hex tăng dần')]:
            add(f'{kind}_{pos:02d}', f'Cặp {pos+1}–{pos+2}: {label}', kind, pos=pos)
    for char in HEX:
        for minimum in range(1, 6):
            add(f'count_{char}_ge{minimum}', f'Có ít nhất {minimum} ký tự {char}', 'char_count', char=char, minimum=minimum)
    for size in (4, 8, 12, 16, 32):
        for start in range(0, 33-size, 4):
            thresholds = range(1, size) if size < 32 else range(4, 29, 2)
            for minimum in thresholds:
                add(f'digits_{start}_{size}_ge{minimum}', f'Đoạn {start+1}–{start+size} có ít nhất {minimum} số',
                    'window_digits', start=start, size=size, minimum=minimum)
            for minimum in range(2, min(size, 16)+1):
                add(f'unique_{start}_{size}_ge{minimum}', f'Đoạn {start+1}–{start+size} có ít nhất {minimum} ký tự khác nhau',
                    'window_unique', start=start, size=size, minimum=minimum)
    for kind, key, values in [('max_digits', 'Cụm số dài nhất', range(2, 13)),
                              ('max_letters', 'Cụm chữ dài nhất', range(2, 9)),
                              ('repeats', 'Số cặp ký tự giống nhau liền kề', range(1, 7)),
                              ('unique', 'Số ký tự khác nhau', range(8, 17)),
                              ('transitions', 'Số lần chuyển số/chữ', range(2, 24, 2)),
                              ('prefix_digits', 'Cụm số đầu ID', range(1, 9)),
                              ('suffix_digits', 'Cụm số cuối ID', range(1, 9))]:
        for minimum in values:
            add(f'{kind}_ge{minimum}', f'{key} ít nhất {minimum}', 'stat', key=kind, minimum=minimum)
    for q in range(20, 40):
        add(f'entropy_ge{q}', f'Entropy ký tự ít nhất {q/10:.1f}', 'stat', key='entropy', minimum=q/10)
    for start in (0, 30):
        for a in HEX:
            for b in HEX:
                add(f'pair_{start}_{a}{b}', f'Hai ký tự {start+1}–{start+2} là {a}{b}', 'pair_value', start=start, value=a+b)
    add('legacy_first8_6to7', '8 ký tự đầu có 6–7 số', 'legacy', variant='digits8')
    add('legacy_last_9cef', 'Ký tự cuối thuộc 9/c/e/f', 'legacy', variant='last')
    add('legacy_run_5to7', 'Cụm số dài nhất có 5–7 ký tự', 'legacy', variant='run')
    assert len({r['name'] for r in rules}) == len(rules)
    return tuple(rules)


RULE_BANK = build_rule_bank()
RULE_COUNT = len(RULE_BANK)
RULE_BY_NAME = {r['name']: r for r in RULE_BANK}


def describe(identifier: str) -> dict[str, Any]:
    if not re.fullmatch(r'[0-9a-f]{32}', identifier):
        raise ValueError('ID phải gồm đúng 32 ký tự hex chữ thường.')
    chars = Counter(identifier)
    digits = [c in '0123456789' for c in identifier]
    return {'id': identifier, 'digits': digits, 'values': [int(c, 16) for c in identifier], 'counts': chars,
            'max_digits': max([len(x) for x in re.findall(r'[0-9]+', identifier)] or [0]),
            'max_letters': max([len(x) for x in re.findall(r'[a-f]+', identifier)] or [0]),
            'repeats': sum(a == b for a, b in zip(identifier, identifier[1:])),
            'unique': len(chars), 'transitions': sum(a != b for a, b in zip(digits, digits[1:])),
            'prefix_digits': len(re.match(r'[0-9]*', identifier).group()),
            'suffix_digits': len(re.search(r'[0-9]*$', identifier).group()),
            'entropy': -sum((n/32)*math.log2(n/32) for n in chars.values())}


def evaluate_rule(r: dict[str, Any], d: dict[str, Any]) -> float:
    kind = r['kind']
    if kind == 'position': value = d['id'][r['pos']] == r['char']
    elif kind == 'digit_at': value = d['digits'][r['pos']]
    elif kind == 'bit_at': value = (d['values'][r['pos']] >> r['bit']) & 1
    elif kind == 'equal_pair': value = d['id'][r['pos']] == d['id'][r['pos']+1]
    elif kind == 'digits_pair': value = d['digits'][r['pos']] and d['digits'][r['pos']+1]
    elif kind == 'letters_pair': value = not d['digits'][r['pos']] and not d['digits'][r['pos']+1]
    elif kind == 'ascending_pair': value = d['values'][r['pos']] < d['values'][r['pos']+1]
    elif kind == 'char_count': value = d['counts'][r['char']] >= r['minimum']
    elif kind == 'window_digits': value = sum(d['digits'][r['start']:r['start']+r['size']]) >= r['minimum']
    elif kind == 'window_unique': value = len(set(d['id'][r['start']:r['start']+r['size']])) >= r['minimum']
    elif kind == 'stat': value = d[r['key']] >= r['minimum']
    elif kind == 'pair_value': value = d['id'][r['start']:r['start']+2] == r['value']
    elif kind == 'legacy':
        value = (6 <= sum(d['digits'][:8]) <= 7) if r['variant'] == 'digits8' else (d['id'][-1] in '9cef') if r['variant'] == 'last' else (5 <= d['max_digits'] <= 7)
    else: raise ValueError('Loại quy tắc chưa được hỗ trợ.')
    return float(value)


@lru_cache(maxsize=4096)
def rule_vector(identifier: str) -> tuple[float, ...]:
    d = describe(identifier)
    return tuple(evaluate_rule(rule, d) for rule in RULE_BANK)


def rule_matrix(identifiers) -> np.ndarray:
    return np.asarray([rule_vector(i) for i in identifiers], dtype=float)


def select_columns(x: np.ndarray, y: np.ndarray, k: int, min_support: int = 3):
    """Only training x/y are allowed here. Remove constant/rare/duplicate rules."""
    n = len(y)
    support = x.sum(axis=0)
    eligible = np.flatnonzero((support >= min_support) & (support <= n-min_support))
    seen = set()
    unique = []
    for j in eligible:
        signature = np.packbits(x[:, j].astype(bool)).tobytes()
        if signature not in seen:
            unique.append(int(j)); seen.add(signature)
    if not unique or len(set(y)) < 2:
        return [], {'eligible': len(eligible), 'unique': len(unique)}
    columns = np.asarray(unique)
    matched = support[columns]
    matched_success = (x[:, columns] * y[:, None]).sum(axis=0)
    # Smoothed difference of conditional success rates, attenuated for low support.
    difference = (matched_success+1)/(matched+2) - (y.sum()-matched_success+1)/(n-matched+2)
    strength = np.abs(difference) * np.sqrt(matched*(n-matched))/n
    ranked = sorted(zip(columns.tolist(), strength.tolist()), key=lambda row: (-row[1], RULE_BANK[row[0]]['name']))
    selected = [j for j, _ in ranked[:k]]
    return selected, {'eligible': len(eligible), 'unique': len(unique)}


def fit_rules(records: dict[str, bool], k: int = 16, c: float = .1,
              min_support: int = 3, penalty: str = 'l2') -> dict[str, Any]:
    identifiers = list(records)
    y = np.asarray([int(records[i]) for i in identifiers], dtype=int)
    base = (int(y.sum())+1)/(len(y)+2)
    empty = {'schema': RULE_SCHEMA, 'available': False, 'bank_size': RULE_COUNT,
             'training_count': len(y), 'baseline': base, 'C': c, 'k': k,
             'min_support': min_support, 'penalty': penalty,
             'rules': [], 'coefficients': [], 'intercept': None}
    if len(set(y)) < 2:
        return empty
    x = rule_matrix(identifiers)
    columns, screening = select_columns(x, y, k, min_support)
    if not columns:
        return {**empty, 'screening': screening}
    estimator = LogisticRegression(C=c, penalty=penalty, l1_ratio=1 if penalty=='l1' else 0,
        solver='liblinear' if penalty == 'l1' else 'lbfgs', max_iter=3000, tol=1e-8, random_state=0)
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter('always', ConvergenceWarning)
        warnings.simplefilter('ignore', FutureWarning)
        estimator.fit(x[:, columns], y)
    if any(issubclass(w.category, ConvergenceWarning) for w in caught):
        raise ValueError('Bộ luật chưa hội tụ; không phát hành snapshot này.')
    result = {**empty, 'available': True, 'screening': screening,
              'rules': [dict(RULE_BANK[j]) for j in columns],
              'coefficients': estimator.coef_[0].tolist(), 'intercept': float(estimator.intercept_[0])}
    validate_rules(result)
    return result


def validate_rules(model):
    if model.get('schema') != RULE_SCHEMA:
        raise ValueError('Schema bộ luật chưa được hỗ trợ.')
    if not model.get('available'):
        return
    rules, coefficients = model['rules'], model['coefficients']
    if not rules or len(rules) != len(coefficients) or len({r['name'] for r in rules}) != len(rules):
        raise ValueError('Danh sách quy tắc/hệ số không hợp lệ.')
    for r in rules:
        if RULE_BY_NAME.get(r.get('name')) != r:
            raise ValueError('Định nghĩa quy tắc lưu trong snapshot không khớp schema.')
    if not all(math.isfinite(v) for v in [model['intercept'], *coefficients]):
        raise ValueError('Bộ luật có hệ số không hữu hạn.')


def predict_rules(model, identifier):
    validate_rules(model)
    if not model['available']:
        return None
    d = describe(identifier)
    z = model['intercept'] + sum(evaluate_rule(r,d)*w for r,w in zip(model['rules'], model['coefficients'], strict=True))
    return 1/(1+math.exp(-z)) if z>=0 else math.exp(z)/(1+math.exp(z))


def explain_rules(model, identifier):
    if not model.get('available'):
        return None
    validate_rules(model)
    d = describe(identifier)
    return {'schema':RULE_SCHEMA, 'intercept':model['intercept'],
            'terms':[{'name':r['name'],'label':r['label'],'matched':bool(evaluate_rule(r,d)),
                      'coefficient':w,'contribution':w*evaluate_rule(r,d)}
                     for r,w in zip(model['rules'],model['coefficients'],strict=True)]}
