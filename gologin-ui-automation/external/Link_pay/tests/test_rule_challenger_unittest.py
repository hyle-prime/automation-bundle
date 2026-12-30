"""Stdlib regression checks: python -m unittest discover -s tests -p '*unittest.py'.

Fixtures reconstruct the supplied frozen ledger in temporary directories.
They never edit the user's source file or production state.
"""
from __future__ import annotations
import copy
import hashlib
import json
import math
import os
from pathlib import Path
from contextlib import closing
import sqlite3
import tempfile
import unittest

from pay_learning import Engine, RULE_MODEL_KEY, MODEL_REGISTRY_REVISION, _probabilities, _legacy20_feature_vector
from pay_rules import RULE_BANK, RULE_COUNT, describe, evaluate_rule, fit_rules, predict_rules, explain_rules, validate_rules

ROOT=Path(__file__).resolve().parents[1]
EVIDENCE=json.loads((ROOT/'reports/rule_audit_evidence.json').read_text(encoding='utf-8'))
TABLES=('models','outcomes','predictions','batches','outcome_revisions','outcome_membership','dataset_events','ui_forecasts')


def dump(path,table):
    with closing(sqlite3.connect(path)) as db, db:
        db.row_factory=sqlite3.Row
        return [dict(r) for r in db.execute('SELECT * FROM '+table+' ORDER BY rowid')]


def write_records(path,records):
    path.write_text(''.join('oaics_'+i+(' X' if y else '')+'\n' for i,y in records.items()),encoding='utf-8')


def fresh(number):
    return f'f7e12a{number:026x}'


class RuleEngineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.active={i:bool(y) for i,y in EVIDENCE['active'].items()}
        cls.model=fit_rules(cls.active,k=16,c=.01)

    def test_rule_bank_size_and_names(self):
        self.assertEqual(RULE_COUNT,1927)
        self.assertEqual(len({r['name'] for r in RULE_BANK}),RULE_COUNT)

    def test_supported_and_interpretable_rules(self):
        self.assertTrue(self.model['available'])
        self.assertEqual(len(self.model['rules']),16)
        for r in self.model['rules']:
            matched=sum(evaluate_rule(r,describe(i)) for i in self.active)
            self.assertGreaterEqual(matched,3)
            self.assertGreaterEqual(len(self.active)-matched,3)

    def test_explanation_reconstructs_same_probability(self):
        for i in self.active:
            e=explain_rules(self.model,i)
            z=e['intercept']+sum(t['contribution'] for t in e['terms'])
            self.assertAlmostEqual(predict_rules(self.model,i),1/(1+math.exp(-z)),places=14)
            self.assertTrue(all(t['contribution']==0 for t in e['terms'] if not t['matched']))

    def test_missing_classes_not_faked(self):
        model=fit_rules({next(iter(self.active)):True})
        self.assertFalse(model['available'])
        self.assertIsNone(predict_rules(model,fresh(1)))

    def test_audit_challenger_matches_deployed_inference(self):
        from reports.broad_rule_audit import fit_predict, BY_NAME
        train=dict(list(self.active.items())[:-3])
        identifiers=list(self.active)[-3:]+[fresh(1)]
        snapshot=fit_rules(train,k=16,c=.01)
        replay=fit_predict(train,identifiers,BY_NAME['rules_k16_c0.01'])
        for identifier,p in zip(identifiers,replay,strict=True):
            self.assertNotIn(identifier,train)
            self.assertAlmostEqual(predict_rules(snapshot,identifier),p,places=12)

    def test_bad_snapshot_is_rejected(self):
        for mutation in ('schema','coefficient','rule'):
            m=copy.deepcopy(self.model)
            if mutation=='schema':m['schema']='unsupported-v100'
            elif mutation=='coefficient':m['coefficients'][0]=float('nan')
            else:m['rules'][0]['kind']='execute_code'
            with self.assertRaises(ValueError):validate_rules(m)

    def test_all_legacy_snapshots_keep_original_primary_inference(self):
        ids=list(EVIDENCE['truth']) if 'truth' in EVIDENCE else [r['id'] for r in EVIDENCE['tables']['outcomes']]
        for m in EVIDENCE['models'].values():
            for i in ids:
                p=_probabilities(m,i)
                baseline=(m['success_count']+1)/(m['trained_count']+2)
                g=m['counts'][i[5]];n=g['success']+g['fail']
                v4=(g['success']+1)/(n+2) if n else baseline
                logistic=m['logistic'];q=None
                if logistic['available']:
                    z=logistic['intercept']+sum(a*b for a,b in zip(logistic['coefficients'],_legacy20_feature_vector(i)))
                    q=1/(1+math.exp(-z))
                self.assertEqual(p['baseline'],baseline)
                self.assertEqual(p['adaptive_v4'],v4)
                if q is not None:self.assertAlmostEqual(p['logistic'],q,places=14)
                expected=v4 if m.get('policy_id','legacy-v4')=='legacy-v4' else q if q is not None else baseline
                self.assertAlmostEqual(p['primary_probability'],expected,places=14)
                self.assertIsNone(p['rule_challenger_probability'])


class PersistenceTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='rule-challenger-')
        self.root=Path(self.temp.name);self.source=self.root/'results.txt';self.state=self.root/'state'
        self.records={i:bool(y) for i,y in EVIDENCE['active'].items()}
        write_records(self.source,self.records)
        engine=Engine(self.source,self.state,stable_seconds=0);engine.close()
        self.db=self.state/'state.sqlite3'
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute('PRAGMA foreign_keys=OFF')
            for table in reversed(TABLES):db.execute('DELETE FROM '+table)
            for table in TABLES:
                for row in EVIDENCE['tables'][table]:
                    fields=list(row)
                    db.execute('INSERT INTO '+table+'('+','.join(fields)+') VALUES('+','.join('?' for _ in fields)+')',tuple(row[k] for k in fields))
            db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('source_path',?)",(os.path.normcase(str(self.source.resolve())),))
            db.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('accepted_raw_sha256',?)",(hashlib.sha256(self.source.read_bytes()).hexdigest(),))
        self.before={t:dump(self.db,t) for t in TABLES}
        self.engine=Engine(self.source,self.state,stable_seconds=0)

    def tearDown(self):
        self.engine.close();self.temp.cleanup()

    def settle(self):self.engine.poll();self.engine.poll()

    def test_registry_upgrade_adds_one_snapshot_without_new_validation(self):
        self.assertEqual(self.engine.status()['model']['version'],33)
        self.assertIsNone(self.engine.predict(fresh(1))['rows'][0]['rule_challenger_probability'])
        self.settle();status=self.engine.status()
        self.assertEqual(status['model']['version'],34)
        self.assertEqual(status['model']['training_reason'],'rule_registry_upgrade')
        self.assertEqual(status['model']['model_registry_revision'],MODEL_REGISTRY_REVISION)
        self.assertTrue(status['rule_challenger']['available'])
        self.assertEqual(status['rule_challenger']['bank_size'],1927)
        self.assertEqual(status['evaluation']['current_label_models'][RULE_MODEL_KEY]['n'],0)
        for t in TABLES:
            actual=dump(self.db,t)
            self.assertEqual(actual[:len(self.before[t])],self.before[t])
            self.assertEqual(len(actual),len(self.before[t])+(1 if t=='models' else 0))
        self.settle();self.assertEqual(self.engine.status()['model']['version'],34)

    def test_queries_do_not_train_or_change_history(self):
        self.settle();before={t:dump(self.db,t) for t in TABLES}
        result=self.engine.predict(fresh(1)+'\n'+fresh(2)+' X')
        self.assertIsNotNone(result['rows'][0]['rule_challenger_probability'])
        for t in TABLES:self.assertEqual(dump(self.db,t),before[t])

    def test_new_batch_scores_shadow_before_learning_and_keeps_rows(self):
        self.settle();new={fresh(1):True,fresh(2):False}
        expected={i:self.engine.predict(i)['rows'][0]['rule_challenger_probability'] for i in new}
        self.records.update(new);write_records(self.source,self.records);self.settle()
        batch=dump(self.db,'batches')[-1];meta=json.loads(batch['metrics_json']);saved=meta['_rule_shadow_records']
        self.assertEqual(len(saved),2)
        for r in saved:
            self.assertEqual(r['probability'],expected[r['id']]);self.assertEqual(r['model_version'],34)
        self.assertEqual(self.engine.status()['evaluation']['current_label_models'][RULE_MODEL_KEY]['n'],2)
        frozen=dump(self.db,'batches')
        self.records[fresh(2)]=True;write_records(self.source,self.records);self.settle()
        self.assertEqual(dump(self.db,'batches'),frozen)
        self.assertEqual(self.engine.status()['evaluation']['current_label_models'][RULE_MODEL_KEY]['n'],2)
        del self.records[fresh(2)];write_records(self.source,self.records);self.settle()
        self.assertEqual(dump(self.db,'batches'),frozen)
        self.assertEqual(self.engine.status()['evaluation']['current_label_models'][RULE_MODEL_KEY]['n'],2)

    def test_first_gui_forecast_saves_both_algorithms_without_backfill(self):
        self.settle();initial_ui=dump(self.db,'ui_forecasts')
        r=self.engine.predict_for_ui(fresh(5),'primary',.6)
        self.assertEqual(r['forecast_log']['recorded_count'],1)
        forecast=dump(self.db,'ui_forecasts')[-1]
        self.assertEqual(json.loads(forecast['probabilities_json'])[RULE_MODEL_KEY],r['rows'][0]['rule_challenger_probability'])
        self.assertEqual(dump(self.db,'ui_forecasts')[:len(initial_ui)],initial_ui)
        again=self.engine.predict_for_ui(fresh(5),'primary',.7)
        self.assertEqual(again['forecast_log']['recorded_count'],0)
        self.records[fresh(5)]=False;write_records(self.source,self.records);self.settle()
        metrics=self.engine.status()['evaluation']['ui_forecasts']['rule_challenger']['metrics']
        self.assertEqual(metrics['n'],1)
        self.assertEqual(metrics['success_rate'],0)
        self.assertEqual(dump(self.db,'ui_forecasts')[-1]['probabilities_json'],forecast['probabilities_json'])

    def test_data_integrity_after_upgrade_and_training(self):
        self.settle();self.records[fresh(3)]=True;write_records(self.source,self.records);self.settle()
        with closing(sqlite3.connect(self.db)) as db, db:
            self.assertEqual(db.execute('PRAGMA integrity_check').fetchone()[0],'ok')
            self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(),[])


if __name__=='__main__':unittest.main(verbosity=2)
