"""Local HTTP integration checks; never visit checkout or edit supplied state."""
from __future__ import annotations

from html.parser import HTMLParser
from http.client import HTTPConnection
import json
from pathlib import Path
import re
from contextlib import closing
import sqlite3
import tempfile
import threading
import time
import unittest

from pay_learning import Engine, RULE_MODEL_KEY
from pay_server import LearningApplication, create_server

ROOT=Path(__file__).resolve().parents[1]
ACTIVE=json.loads((ROOT/'reports/rule_audit_evidence.json').read_text(encoding='utf-8'))['active']


class IDs(HTMLParser):
    def __init__(self):super().__init__();self.ids=[]
    def handle_starttag(self,tag,attrs):
        self.ids.extend(value for name,value in attrs if name=='id')


class RuleHTTPTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(prefix='rule-http-')
        self.root=Path(self.temp.name);self.source=self.root/'results.txt';self.state=self.root/'state'
        self.source.write_text(''.join('oaics_'+i+(' X' if y else '')+'\n' for i,y in ACTIVE.items()),encoding='utf-8')
        self.engine=Engine(self.source,self.state,stable_seconds=0)
        self.engine.poll();self.engine.poll()
        self.app=LearningApplication(self.engine,poll_interval=.02)
        self.server=create_server(self.app,self.state,0)
        self.port=self.server.server_address[1]
        self.thread=threading.Thread(target=lambda:self.server.serve_forever(poll_interval=.01),daemon=True)
        self.thread.start();self.app.start()

    def tearDown(self):
        self.server.shutdown();self.server.server_close();self.thread.join(timeout=3)
        self.app.close();self.temp.cleanup()

    def request(self,method,path,payload=None,headers=None):
        connection=HTTPConnection('127.0.0.1',self.port,timeout=5)
        try:
            body=None if payload is None else json.dumps(payload).encode('utf-8')
            connection.request(method,path,body=body,headers={'Content-Type':'application/json',**(headers or {})})
            response=connection.getresponse()
            return response.status,dict(response.getheaders()),response.read()
        finally:connection.close()

    def status(self):
        code,_,body=self.request('GET','/api/status');self.assertEqual(code,200)
        return json.loads(body)

    def test_assets_include_all_script_targets_and_rule_panel(self):
        code,headers,html=self.request('GET','/classic');self.assertEqual(code,200)
        self.assertIn('no-store',headers['Cache-Control'])
        document=html.decode('utf-8');parser=IDs();parser.feed(document)
        self.assertEqual(len(parser.ids),len(set(parser.ids)))
        self.assertIn('rule-lab-weights',parser.ids);self.assertIn('V6',document)
        code,_,script=self.request('GET','/app.js');self.assertEqual(code,200)
        targets=set(re.findall(r"\$\('([^']+)'\)",script.decode('utf-8')))
        self.assertEqual(targets-set(parser.ids),set())
        self.assertEqual(self.request('GET','/style.css')[0],200)

    def test_http_forecasts_are_frozen_before_watcher_learns_results(self):
        identifiers=[f'f7e12a{number:026x}' for number in (101,102)]
        code,_,body=self.request('POST','/api/predict',{'text':'\n'.join(identifiers),'displayed_model':'primary','selection_threshold':.6})
        self.assertEqual(code,200);result=json.loads(body)
        self.assertEqual(result['forecast_log']['recorded_count'],2)
        probabilities={row['id']:row['rule_challenger_probability'] for row in result['rows']}
        for p in probabilities.values():self.assertTrue(0<p<1)
        with self.source.open('a',encoding='utf-8') as output:
            output.write('oaics_'+identifiers[0]+' X\noaics_'+identifiers[1]+'\n')
        deadline=time.monotonic()+5
        while time.monotonic()<deadline:
            status=self.status()
            if status['model']['trained_count']==49:break
            time.sleep(.02)
        self.assertEqual(status['model']['trained_count'],49)
        self.assertEqual(status['evaluation']['current_label_models'][RULE_MODEL_KEY]['n'],2)
        self.assertEqual(status['evaluation']['ui_forecasts']['rule_challenger']['metrics']['n'],2)
        self.assertEqual(status['evaluation']['ui_forecasts']['rule_challenger']['pending'],0)
        with closing(sqlite3.connect(self.state/'state.sqlite3')) as db, db:
            for identifier,raw in db.execute('SELECT id,probabilities_json FROM ui_forecasts'):
                self.assertEqual(json.loads(raw)[RULE_MODEL_KEY],probabilities[identifier])
        code,_,body=self.request('POST','/api/predict',{'text':'\n'.join(identifiers)})
        self.assertEqual(code,200)
        self.assertEqual(json.loads(body)['forecast_log']['recorded_count'],0)

    def test_experimental_model_cannot_replace_primary_through_api(self):
        query={'text':'f7e12a'+f'{103:026x}','displayed_model':RULE_MODEL_KEY}
        self.assertEqual(self.request('POST','/api/predict',query)[0],400)
        self.assertEqual(self.request('POST','/api/predict',{'text':query['text']},headers={'Origin':'https://example.invalid'})[0],403)
        self.assertEqual(self.status()['evaluation']['ui_forecasts']['created_count'],0)


if __name__=='__main__':unittest.main(verbosity=2)
