"""Broad retrospective rule audit with immutable, versioned training evidence.

Source and production SQLite are read-only. Rules are selected inside each
training subset. The newest five ingestion batches are excluded from choosing
the temporal winner. They are not a newly collected external experiment.
"""
from __future__ import annotations
import argparse
from collections import Counter, defaultdict
import csv
from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
import sqlite3
import sys
import time
import warnings
import platform

import numpy as np
import scipy
import sklearn
from scipy.special import expit
from sklearn.ensemble import ExtraTreesClassifier
from sklearn.exceptions import ConvergenceWarning
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import StratifiedKFold
from sklearn.preprocessing import StandardScaler
from sklearn.tree import DecisionTreeClassifier

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from pay_learning import parse_line, _digest_records, _legacy20_feature_vector
from pay_rules import RULE_COUNT, RULE_BANK, describe, rule_matrix, select_columns, fit_rules

SEED = 20261125
HEX = '0123456789abcdef'


def candidates():
    rows = [{'name':'baseline','kind':'baseline','complexity':0},
            {'name':'v4_sixth','kind':'category','position':5,'alpha':2,'complexity':1}]
    for pos in range(32):
        for alpha in (2, 8):
            rows.append({'name':f'category_p{pos+1:02d}_a{alpha}','kind':'category','position':pos,'alpha':alpha,'complexity':2})
    for family, cs in [('legacy20',(.01,.03,.1,.3,1)),('characters',(.003,.01,.03,.1,.3,1)),('summaries',(.01,.1,1))]:
        for c in cs:
            rows.append({'name':f'lr_{family}_c{c:g}','kind':'lr','features':family,'C':c,'complexity':3 if family=='legacy20' else 5})
    for k in (8,16,32):
        for c in (.01,.1,.3):
            rows.append({'name':f'rules_k{k}_c{c:g}','kind':'rules','k':k,'C':c,'penalty':'l2','complexity':4})
    for k in (16,32):
        for c in (.1,1):
            rows.append({'name':f'rules_l1_k{k}_c{c:g}','kind':'rules','k':k,'C':c,'penalty':'l1','complexity':5})
    for depth in (1,2,3):
        for leaf in (3,5):
            rows.append({'name':f'tree_d{depth}_leaf{leaf}','kind':'tree','depth':depth,'leaf':leaf,'complexity':6})
    for alpha in (1,8):
        rows.append({'name':f'naive_bayes_a{alpha}','kind':'nb','alpha':alpha,'complexity':6})
    for k in (5,11):
        rows.append({'name':f'hamming_knn_{k}','kind':'knn','k':k,'complexity':6})
    for weight in (.25,.5,.75):
        rows.append({'name':f'blend_lr20_{weight:g}','kind':'blend','weight':weight,'complexity':3})
    for depth in (2,4):
        rows.append({'name':f'extratrees_d{depth}','kind':'forest','depth':depth,'complexity':7})
    return rows


CANDIDATES = candidates()
BY_NAME = {c['name']:c for c in CANDIDATES}


def load_evidence():
    raw=(ROOT/'link_result.txt').read_bytes()
    parsed={}
    for line in raw.decode('utf-8-sig').splitlines():
        if line.strip():
            identifier,label=parse_line(line)
            if identifier in parsed and parsed[identifier]!=label:raise ValueError('Conflicting duplicate labels')
            parsed[identifier]=label
    with sqlite3.connect((ROOT/'.link_pay/state.sqlite3').as_uri()+'?mode=ro',uri=True) as db:
        db.row_factory=sqlite3.Row
        db.execute('BEGIN')
        tables={table:[dict(r) for r in db.execute('SELECT * FROM '+table+' ORDER BY rowid')]
                for table in ('models','outcomes','outcome_revisions','dataset_events','outcome_membership','predictions','batches','ui_forecasts')}
        db.rollback()
    models={r['version']:json.loads(r['snapshot_json']) for r in tables['models']}
    truth={r['id']:bool(r['actual']) for r in tables['outcomes']}
    membership={r['id']:bool(r['active']) for r in tables['outcome_membership']}
    active={i:y for i,y in truth.items() if membership[i]}
    assert active==parsed
    revisions=defaultdict(list);events=defaultdict(list)
    for r in tables['outcome_revisions']:revisions[r['id']].append(r)
    for r in tables['dataset_events']:events[r['id']].append(r)
    training={}
    for version,model in models.items():
        records={}
        for r in tables['outcomes']:
            if r['ingested_at']>model['created_at']:continue
            identifier=r['id'];history=revisions[identifier]
            y=bool(history[0]['old_actual']) if history else bool(r['actual'])
            for rev in history:
                if rev['version_after']<=version:y=bool(rev['new_actual'])
            included=True
            for event in events[identifier]:
                if event['version_after']<=version:included=event['action']=='restored'
            if included:records[identifier]=y
        assert len(records)==model['trained_count']
        assert _digest_records(records)==model['data_sha256'],version
        training[version]=records
    trace=[]
    for r in tables['predictions']:
        if r['model_key']!='logistic':continue
        assert r['id'] not in training[r['model_version']]
        trace.append({**r,'latest_actual':truth[r['id']]})
    trace.sort(key=lambda r:(r['batch_id'],r['id']))
    assert len(trace)==len(set(r['id'] for r in trace))
    return {'source_sha256':hashlib.sha256(raw).hexdigest(),'tables':tables,'models':models,
            'training':training,'active':active,'truth':truth,'trace':trace}


def load_frozen_evidence():
    evidence=json.loads((ROOT/'reports/rule_audit_evidence.json').read_text(encoding='utf-8'))
    evidence['models']={int(k):v for k,v in evidence['models'].items()}
    evidence['training']={int(k):v for k,v in evidence['training'].items()}
    evidence['truth']={row['id']:bool(row['actual']) for row in evidence['tables']['outcomes']}
    for version,records in evidence['training'].items():
        model=evidence['models'][version]
        assert len(records)==model['trained_count']
        assert _digest_records(records)==model['data_sha256']
    for row in evidence['trace']:
        assert row['id'] not in evidence['training'][row['model_version']]
    return evidence


@lru_cache(maxsize=4096)
def vector(identifier,family):
    if family=='legacy20':return tuple(_legacy20_feature_vector(identifier))
    if family=='characters':return tuple(float(c==h) for c in identifier for h in HEX)
    d=describe(identifier)
    return tuple([sum(d['digits'])/32,sum(d['digits'][:8])/8,d['max_digits']/32,d['max_letters']/32,
                  d['unique']/16,d['repeats']/31,d['transitions']/31,d['entropy']/4,
                  d['prefix_digits']/32,d['suffix_digits']/32]+[d['counts'][c]/32 for c in HEX])


def matrix(ids,family):return np.asarray([vector(i,family) for i in ids],dtype=float)


def fit_predict(records,identifiers,candidate):
    train=list(records);y=np.asarray([int(records[i]) for i in train]);n=len(y)
    baseline=float((y.sum()+1)/(n+2));kind=candidate['kind']
    if kind=='baseline' or len(set(y))<2:return np.full(len(identifiers),baseline)
    if kind=='category':
        pos=candidate['position'];alpha=candidate['alpha']
        counts=Counter(i[pos] for i in train);s=Counter(i[pos] for i in train if records[i])
        prior = .5 if candidate['name']=='v4_sixth' else baseline
        return np.array([(s[i[pos]]+alpha*prior)/(counts[i[pos]]+alpha) if counts[i[pos]] else baseline for i in identifiers])
    if kind=='blend':
        p=fit_predict(records,identifiers,BY_NAME['lr_legacy20_c0.1'])
        return candidate['weight']*p+(1-candidate['weight'])*baseline
    if kind=='knn':
        a=np.array([[int(c,16) for c in i] for i in train]);b=np.array([[int(c,16) for c in i] for i in identifiers]);out=[]
        for row in b:
            distance=np.sum(a!=row,axis=1);nearest=np.argsort(distance,kind='stable')[:min(candidate['k'],n)]
            out.append((y[nearest].sum()+1)/(len(nearest)+2))
        return np.asarray(out)
    if kind=='nb':
        a=np.array([[int(c,16) for c in i] for i in train]);b=np.array([[int(c,16) for c in i] for i in identifiers]);z=np.full(len(b),math.log(baseline/(1-baseline)));alpha=candidate['alpha']
        for pos in range(32):
            if len(set(a[:,pos]))<2:continue
            s=np.bincount(a[:,pos],weights=y,minlength=16);f=np.bincount(a[:,pos],weights=1-y,minlength=16)
            z+=np.log((s[b[:,pos]]+alpha)/(y.sum()+16*alpha))-np.log((f[b[:,pos]]+alpha)/(n-y.sum()+16*alpha))
        return expit(z)
    if kind in ('rules','tree','forest'):
        x=rule_matrix(train);columns,_=select_columns(x,y,candidate.get('k',64),3)
        if not columns:return np.full(len(identifiers),baseline)
        xt=rule_matrix(identifiers)[:,columns];x=x[:,columns]
    else:
        x=matrix(train,candidate['features']);xt=matrix(identifiers,candidate['features']);active=np.ptp(x,axis=0)>1e-12;x=x[:,active];xt=xt[:,active]
        if x.shape[1]==0:return np.full(len(identifiers),baseline)
        if candidate['features']=='summaries':
            scaler=StandardScaler().fit(x);x=scaler.transform(x);xt=scaler.transform(xt)
    if kind=='tree':estimator=DecisionTreeClassifier(max_depth=candidate['depth'],min_samples_leaf=candidate['leaf'],random_state=SEED)
    elif kind=='forest':estimator=ExtraTreesClassifier(n_estimators=48,max_depth=candidate['depth'],min_samples_leaf=3,n_jobs=1,random_state=SEED)
    else:
        penalty=candidate.get('penalty','l2')
        estimator=LogisticRegression(C=candidate['C'],penalty=penalty,l1_ratio=1 if penalty=='l1' else 0,solver='liblinear' if penalty=='l1' else 'lbfgs',max_iter=3000,tol=1e-8,random_state=0)
    with warnings.catch_warnings():
        warnings.simplefilter('ignore',FutureWarning)
        warnings.simplefilter('error',ConvergenceWarning)
        estimator.fit(x,y)
    return estimator.predict_proba(xt)[:,list(estimator.classes_).index(1)]


def metrics(y,p):
    y=np.asarray(y,dtype=float);p=np.asarray(p,dtype=float);clipped=np.clip(p,1e-12,1-1e-12)
    return {'n':len(y),'success':int(y.sum()),'mean_probability':float(p.mean()),'success_rate':float(y.mean()),
            'brier':float(np.mean((p-y)**2)),'log_loss':float(-np.mean(y*np.log(clipped)+(1-y)*np.log1p(-clipped))),
            'above_60':{'n':int((p>.6).sum()),'success':int(y[p>.6].sum())},
            'above_50':{'n':int((p>.5).sum()),'success':int(y[p>.5].sum())}}


def paired_bootstrap(y,candidate,reference,groups,repeats=10000):
    y=np.asarray(y);delta=(np.asarray(candidate)-y)**2-(np.asarray(reference)-y)**2
    unique=sorted(set(groups));rng=np.random.default_rng(SEED);sums=np.array([delta[np.array(groups)==g].sum() for g in unique]);sizes=np.array([sum(k==g for k in groups) for g in unique]);draw=rng.integers(0,len(unique),size=(repeats,len(unique)))
    values=sums[draw].sum(axis=1)/sizes[draw].sum(axis=1)
    return {'mean_brier_difference':float(delta.mean()),'descriptive_cluster_95_interval':np.quantile(values,[.025,.975]).tolist(),
            'batch_count':len(unique),'assumption':'Batches exchangeable despite overlapping training snapshots; interval is descriptive, not proof.'}


def write_rule_inventory(active,candidate):
    """Descriptive training counts only; never independent validation scores."""
    ids=list(active);y=np.asarray([int(active[i]) for i in ids]);x=rule_matrix(ids)
    learned=fit_rules(active,k=candidate['k'],c=candidate['C'])
    chosen={r['name']:w for r,w in zip(learned['rules'],learned['coefficients'],strict=True)}
    with (ROOT/'reports/rule_bank_audit.csv').open('w',newline='',encoding='utf-8-sig') as output:
        writer=csv.writer(output)
        writer.writerow(['name','label','kind','definition_json','training_match','match_success','match_fail','unmatch_success','unmatch_fail','eligible_min3','selected_current','coefficient_log_odds'])
        for j,rule in enumerate(RULE_BANK):
            mask=x[:,j].astype(bool);s=int(y[mask].sum());n=int(mask.sum());u=int(y[~mask].sum());m=len(y)-n
            writer.writerow([rule['name'],rule['label'],rule['kind'],json.dumps(rule,ensure_ascii=False,sort_keys=True),n,s,n-s,u,m-u,int(n>=3 and m>=3),int(rule['name'] in chosen),chosen.get(rule['name'],'')])


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--frozen',action='store_true',help='Replay bundled evidence instead of reading live user files.')
    args=parser.parse_args()
    started=time.monotonic();e=load_frozen_evidence() if args.frozen else load_evidence();trace=e['trace'];active=e['active'];models=e['models'];training=e['training']
    groups=[r['batch_id'] for r in trace];unique=sorted(set(groups));holdout_batches=set(unique[-5:])
    development=np.array([j for j,r in enumerate(trace) if r['batch_id'] not in holdout_batches]);test=np.array([j for j,r in enumerate(trace) if r['batch_id'] in holdout_batches]);actual=np.array([int(r['latest_actual']) for r in trace])
    predictions={};by_version=defaultdict(list)
    for j,r in enumerate(trace):by_version[r['model_version']].append(j)
    for ci,c in enumerate(CANDIDATES):
        p=np.empty(len(trace))
        for version,indices in by_version.items():
            ids=[trace[j]['id'] for j in indices]
            assert not set(ids)&set(training[version])
            p[indices]=fit_predict(training[version],ids,c)
        predictions[c['name']]=p
        if ci%20==0:print('temporal candidate',ci+1,'/',len(CANDIDATES),flush=True)
    stored=np.array([r['probability'] for r in trace]);reproduced=predictions['lr_legacy20_c0.1'];assert np.max(np.abs(stored-reproduced))<1e-10
    ranking=[]
    for c in CANDIDATES:
        p=predictions[c['name']];loss=(p[development]-actual[development])**2
        batch_means=np.array([loss[np.array(groups)[development]==g].mean() for g in unique if g not in holdout_batches])
        ranking.append({'candidate':c,'development':metrics(actual[development],p[development]),'development_batch_se':float(batch_means.std(ddof=1)/math.sqrt(len(batch_means)))})
    ranking.sort(key=lambda r:(r['development']['brier'],r['candidate']['complexity'],r['candidate']['name']))
    best=ranking[0];limit=best['development']['brier']+best['development_batch_se']
    one_se=min([r for r in ranking if r['development']['brier']<=limit],key=lambda r:(r['candidate']['complexity'],r['development']['brier'],r['candidate']['name']))
    rule_rows=[r for r in ranking if r['candidate']['kind']=='rules' and r['candidate']['penalty']=='l2']
    best_rule=rule_rows[0]
    for row in ranking:
        p=predictions[row['candidate']['name']]
        row['holdout']=metrics(actual[test],p[test]);row['all_retrospective']=metrics(actual,p)
    print('temporal winners',best['candidate']['name'],one_se['candidate']['name'],best_rule['candidate']['name'],flush=True)
    # Fixed candidates on final active data. Screening and scaling refit inside every split.
    ids=list(active);y=np.array([int(active[i]) for i in ids]);fixed_names=['baseline','lr_legacy20_c0.1','v4_sixth',best['candidate']['name'],one_se['candidate']['name'],best_rule['candidate']['name']]
    fixed_names=list(dict.fromkeys(fixed_names));cv={name:[] for name in fixed_names}
    for repeat in range(12):
        folds=list(StratifiedKFold(n_splits=4,shuffle=True,random_state=SEED+repeat).split(ids,y))
        for name in fixed_names:
            p=np.empty(len(ids))
            for a,b in folds:
                records={ids[j]:bool(y[j]) for j in a};p[b]=fit_predict(records,[ids[j] for j in b],BY_NAME[name])
            cv[name].append(metrics(y,p))
    cv_summary={name:{'mean_brier':float(np.mean([r['brier'] for r in rows])),'min_brier':min(r['brier'] for r in rows),'max_brier':max(r['brier'] for r in rows),'mean_log_loss':float(np.mean([r['log_loss'] for r in rows]))} for name,rows in cv.items()}
    rule_name=best_rule['candidate']['name'];selected_name=one_se['candidate']['name']
    write_rule_inventory(active,best_rule['candidate'])
    comparisons={name:paired_bootstrap(actual[test],predictions[name][test],reproduced[test],np.array(groups)[test].tolist()) for name in dict.fromkeys([rule_name,best['candidate']['name'],selected_name])}
    stored_by_key={key:np.array([next(p['probability'] for p in e['tables']['predictions'] if p['id']==r['id'] and p['model_key']==key) for r in trace]) for key in ('baseline','adaptive_v4','logistic')}
    assert np.max(np.abs(stored_by_key['baseline']-predictions['baseline']))<1e-12
    assert np.max(np.abs(stored_by_key['adaptive_v4']-predictions['v4_sixth']))<1e-12
    all_stored={key:metrics(actual,p) for key,p in stored_by_key.items()}
    result={'seed':SEED,'runtime':{'python':platform.python_version(),'numpy':np.__version__,'scipy':scipy.__version__,'sklearn':sklearn.__version__},'source_sha256':e['source_sha256'],'active_count':len(active),'active_success':sum(active.values()),'historical_count':len(e['truth']),'excluded_count':len(e['truth'])-len(active),'verified_training_snapshots':len(training),'rule_count':RULE_COUNT,'candidate_count':len(CANDIDATES),'trace_count':len(trace),'trace_success':int(actual.sum()),'development_count':len(development),'holdout_count':len(test),'holdout_batches':sorted(holdout_batches),'development_winner':best['candidate'],'one_se_winner':one_se['candidate'],'rule_challenger':best_rule['candidate'],'ranking':ranking,'holdout_comparisons_to_lr20':comparisons,'active_repeated_cv':cv_summary,'active_repeated_cv_detail':cv,'stored_predictions':all_stored,'frozen_reproduction_error':float(np.max(np.abs(stored-reproduced))),'elapsed_seconds':time.monotonic()-started,
      'limitations':['All data were already known; the temporal replay is retrospective, not a new external experiment.','The newest five batches are not used to rank or tune candidates. Do not change the winner after seeing their results.','Training snapshots preserve labels as they actually existed, including temporary FAIL labels later corrected.','Excluded IDs remain in evaluation. Active training includes only currently active labels.','Feature screening, scaling and fitting never use test IDs or their labels.','Rule and candidate definitions were designed after earlier work; selection bias is not eliminated by this audit.','Repeated CV reuses the same active records; repeats are not new independent observations.','No finite dataset here guarantees that every high-probability link succeeds.']}
    out=Path(__file__).with_suffix('.json');out.write_text(json.dumps(result,ensure_ascii=False,indent=2,allow_nan=False),encoding='utf-8')
    evidence={'source_sha256':e['source_sha256'],'active':active,'models':models,'training':training,'trace':trace,'tables':e['tables']}
    (ROOT/'reports/rule_audit_evidence.json').write_text(json.dumps(evidence,ensure_ascii=False,indent=2),encoding='utf-8')
    with (ROOT/'reports/rule_audit_predictions.csv').open('w',newline='',encoding='utf-8-sig') as f:
        w=csv.writer(f);w.writerow(['id','batch','before_version','role','actual_latest','stored_lr20','replay_lr20','selected_one_se','rules_challenger'])
        for j,r in enumerate(trace):w.writerow([r['id'],r['batch_id'],r['model_version'],'holdout' if j in test else 'development',int(r['latest_actual']),stored[j],reproduced[j],predictions[selected_name][j],predictions[rule_name][j]])
    brief={k:v for k,v in result.items() if k not in ('ranking','active_repeated_cv_detail')}
    brief['top_development']=ranking[:8]
    print(json.dumps(brief,ensure_ascii=False,indent=2))


if __name__=='__main__':main()
