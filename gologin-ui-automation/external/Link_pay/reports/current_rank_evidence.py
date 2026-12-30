"""Read-only audit of frozen predictions; no source or database mutations."""
from pathlib import Path
from datetime import datetime, timezone
import sqlite3, json, hashlib, sys, math, re
from zipfile import ZipFile
from collections import Counter
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
from pay_learning import parse_line

def metrics(points):
    n=len(points)
    if not n:return {"n":0,"success":0,"rate":None,"mean_probability":None,"brier":None,"log_loss":None}
    success=sum(y for y,p in points)
    q=success/n; z=1.959963984540054; d=1+z*z/n
    center=(q+z*z/(2*n))/d
    radius=z*math.sqrt(q*(1-q)/n+z*z/(4*n*n))/d
    return {"n":n,"success":success,"rate":q,"mean_probability":sum(p for y,p in points)/n,
            "brier":sum((y-p)**2 for y,p in points)/n,
            "log_loss":-sum(math.log(max(1e-15,min(1-1e-15,p if y else 1-p))) for y,p in points)/n,
            "wilson95_descriptive":[center-radius,center+radius]}

def thresholds(points):
    return {str(c):metrics([(y,p) for y,p in points if p>c]) for c in (.5,.6,.65,.7,.75,.8)}


def zip_grades(current_labels, raw_source):
    path=Path(r"C:/Users/HuyHaySuy/Downloads/chatgpt-checkout-link-list.zip")
    with ZipFile(path) as z:
        code=z.read("src/data/linksData.ts").decode("utf-8-sig")
    original=re.search(r"export const RAW_DATASET_TEXT = `([\s\S]*?)`;",code).group(1)
    def parse_rows(text):
        out=[]
        for line in text.splitlines():
            line=line.strip()
            m=re.search(r"oaics_([0-9a-f]{32})",line,re.I)
            if not m:continue
            out.append((m[1].lower(),bool(re.search(r"\s+[Xx]$",line)),"team-1-month-free" in line or "numSeats=" in line))
        return out
    training=parse_rows(original)
    target=parse_rows(raw_source.decode("utf-8-sig"))
    def fit(rows):
        counts=[{c:[0,0] for c in "0123456789abcdef"} for _ in range(32)]
        for i,y,team in rows:
            for j,c in enumerate(i):counts[j][c][0 if y else 1]+=1
        return counts
    def grade(row,counts):
        i,y,team=row;hi=lo=0
        for j,c in enumerate(i):
            if j==12:continue
            success,fail=counts[j][c]
            hi+=success>fail and success>=2
            lo+=success==0 and fail>=2
        forbidden=bool(re.fullmatch(r"4[0-9]5[0-9]",i[12:16]))
        if not team and lo==0 and hi>=4 and not forbidden:
            return "S" if hi>=7 and i[0].isdigit() else "A"
        if not team and lo<=1 and hi>=5 and not forbidden:return "B"
        return "F"
    def summary(graded):
        out={}
        for tier in ("S","A","B","F","S+A"):
            ys=[y for g,y in graded if g in ("S","A") if tier=="S+A"] if tier=="S+A" else [y for g,y in graded if g==tier]
            out[tier]={"n":len(ys),"success":sum(ys),"rate":sum(ys)/len(ys) if ys else None}
        return out
    counts=fit(training)
    same=summary([(grade(r,counts),r[1]) for r in training])
    loo=summary([(grade(r,fit([x for x in training if x[0]!=r[0]])),r[1]) for r in training])
    known={r[0] for r in training}
    new=[r for r in target if r[0] not in known]
    shared=[r for r in target if r[0] in known]
    old_truth={r[0]:r[1] for r in training}
    return {"zip_sha256":hashlib.sha256(path.read_bytes()).hexdigest(),"zip_rows":len(training),
            "zip_unique_ids":len(known),"zip_success":sum(r[1] for r in training),
            "zip_campaign_counts":dict(Counter("team" if r[2] else "plus" for r in training)),
            "same_data_fit":same,"leave_one_id_out_relearn_hi_lo":loo,
            "current_file_shared_ids":len(shared),"current_label_conflicts":sum(r[1]!=old_truth[r[0]] for r in shared),
            "new_source_rows_outside_zip":len(new),"frozen_zip_rules_on_new_source_only":summary([(grade(r,counts),r[1]) for r in new]),
            "caution":"LOO relearns hi/lo sets without heldout ID, but four hand-picked gates and scan design were chosen using original data. Post-zip examples are few and may be selected by this grade. S/A labels in runtime UI logs do not exist."}

def candidate_audit(raw_source):
    import numpy as np
    from sklearn.linear_model import LogisticRegression
    from sklearn.model_selection import StratifiedKFold
    from sklearn.metrics import roc_auc_score
    from pay_learning import feature_vector
    with ZipFile(r"C:/Users/HuyHaySuy/Downloads/chatgpt-checkout-link-list.zip") as z:
        code=z.read("src/data/linksData.ts").decode("utf-8-sig")
    original=re.search(r"export const RAW_DATASET_TEXT = `([\s\S]*?)`;",code).group(1)
    def parse(text):
        result={}
        for line in text.splitlines():
            if not line.strip():continue
            identifier,label=parse_line(line)
            if label is not None:result[identifier]=label
        return result
    current=parse(raw_source.decode("utf-8-sig"));old=parse(original)
    ids=list(current);y=np.asarray(list(current.values()),dtype=int)
    def vector(i,block):
        if block=="lr20":return feature_vector(i)
        if block=="summaries":
            digits=lambda text:sum(c.isdigit() for c in text)
            return [float(i[0].isdigit()),digits(i[:8])/8,digits(i)/32,
                    max((len(v) for v in re.findall(r"[0-9]+",i)),default=0)/32,
                    float(i[-1].isdigit())]
        return [float(i[j]==c) for j in range(32) if j!=12 for c in "0123456789abcdef"]
    families=[("baseline",0),("lr20",.1),("lr20",.3),("positions",.01),("positions",.1),("summaries",.1),("summaries",1)]
    def name(spec):return spec[0] if spec[0]=="baseline" else spec[0]+"_C"+str(spec[1])
    def predict(spec,train,test):
        train_y=y[train];prior=(train_y.sum()+1)/(len(train_y)+2)
        if spec[0]=="baseline" or len(set(train_y))<2:return np.full(len(test),prior)
        x=np.asarray([vector(ids[j],spec[0]) for j in train])
        t=np.asarray([vector(ids[j],spec[0]) for j in test])
        # Removing constant columns is fit from the training fold only.
        keep=x.var(axis=0)>0
        if not keep.any():return np.full(len(test),prior)
        model=LogisticRegression(C=spec[1],solver="lbfgs",max_iter=2000,tol=1e-8,random_state=0)
        model.fit(x[:,keep],train_y)
        return model.predict_proba(t[:,keep])[:,list(model.classes_).index(1)]
    def extended(points):
        result=metrics(points)
        if len({a for a,p in points})==2:result["roc_auc"]=float(roc_auc_score([a for a,p in points],[p for a,p in points]))
        return result
    outer=list(StratifiedKFold(n_splits=5,shuffle=True,random_state=20261126).split(ids,y))
    fixed={name(spec):np.empty(len(ids)) for spec in families}
    selected=np.empty(len(ids));choices=[]
    for fold,(train,test) in enumerate(outer):
        inner=list(StratifiedKFold(n_splits=3,shuffle=True,random_state=800+fold).split(train,y[train]))
        scores=[]
        for spec in families:
            inner_p=np.empty(len(train))
            for tr,te in inner:inner_p[te]=predict(spec,train[tr],train[te])
            score=float(np.mean((y[train]-inner_p)**2))
            scores.append(score)
            fixed[name(spec)][test]=predict(spec,train,test)
        winner=int(np.argmin(scores));selected[test]=fixed[name(families[winner])][test]
        choices.append(name(families[winner]))
    fixed_scores={key:extended([(int(a),float(p)) for a,p in zip(y,ps)]) for key,ps in fixed.items()}
    bins=[]
    for lo,hi in zip((0,.2,.4,.6,.8),(.2,.4,.6,.8,1.000001)):
        points=[(int(a),float(p)) for a,p in zip(y,fixed["lr20_C0.1"]) if lo<=p<hi]
        bins.append({"lower":lo,"upper":min(hi,1),"metrics":metrics(points)})
    train=np.asarray([j for j,i in enumerate(ids) if i in old]);test=np.asarray([j for j,i in enumerate(ids) if i not in old])
    diag={name(spec):extended([(int(a),float(p)) for a,p in zip(y[test],predict(spec,train,test))]) for spec in families}
    return {"n_distinct":len(ids),"success":int(y.sum()),"method":"One fixed stratified5 outer split; 3fold inner family/C choice only inside outer training. Features fixed before this audit. Historical feature specification and score-selection bias remain.",
            "fixed_candidate_oof":fixed_scores,"nested_selected_oof":extended([(int(a),float(p)) for a,p in zip(y,selected)]),
            "nested_family_choices":choices,"fixed_lr20_oof_bins":bins,
            "frozen_zip104_to_new4_diagnostic_only":diag,
            "cautions":["Candidate audit used all current outcomes to assess the design. A new policy requires future validation.","OOF bin rates and Wilson bounds describe selected historical cases, not a calibrated success guarantee for every future link.","Strong grade gates should use evidence from predictions held out from their own training and must abstain when sparse. Fixed support20 is a design guard, not a theorem proving reliability."]}


def main():
    source=ROOT/"link_result.txt";raw=source.read_bytes();labels={};incomplete=False
    for line in raw.decode("utf-8-sig").splitlines(keepends=True):
        if not line.strip():continue
        if not line.endswith(("\n","\r")):incomplete=True;continue
        identifier,y=parse_line(line)
        if identifier in labels and labels[identifier]!=y:raise ValueError("Conflicting source labels")
        labels[identifier]=y
    final={i:y for i,y in labels.items() if y is not None}
    with sqlite3.connect((ROOT/".link_pay/state.sqlite3").resolve().as_uri()+"?mode=ro",uri=True) as db:
        db.row_factory=sqlite3.Row;db.execute("BEGIN")
        outcomes={r["id"]:dict(r) for r in db.execute("SELECT * FROM outcomes")}
        active={r["id"] for r in db.execute("SELECT id FROM outcome_membership WHERE active=1")}
        forecasts=[dict(r) for r in db.execute("SELECT * FROM ui_forecasts ORDER BY forecasted_at,id")]
        predictions=[dict(r) for r in db.execute("SELECT * FROM predictions ORDER BY batch_id,id")]
        models={r["version"]:json.loads(r["snapshot_json"]) for r in db.execute("SELECT * FROM models")}
        batches=[dict(r) for r in db.execute("SELECT id,created_at,new_count,version_before,version_after FROM batches ORDER BY id")]
        db.rollback()
    truth={i:bool(r["actual"]) for i,r in outcomes.items()}
    db_matched=[f for f in forecasts if f["id"] in truth]
    source_matched=[f for f in forecasts if f["id"] in final]
    group={}
    for f in forecasts:
        key=(f["policy_id"],f["displayed_model"],f["resolved_family"])
        group.setdefault(key,[]).append(f)
    ui=[]
    for key,rows in group.items():
        matched=[r for r in rows if r["id"] in truth]
        frozen=[(truth[r["id"]],r["probability"]) for r in matched]
        comparisons={}
        for family in ("baseline","adaptive_v4","logistic","primary_probability","shadow_rules_v1"):
            points=[(truth[r["id"]],json.loads(r["probabilities_json"])[family]) for r in matched if json.loads(r["probabilities_json"]).get(family) is not None]
            comparisons[family]={"all":metrics(points),"strict_thresholds":thresholds(points)}
        ui.append({"policy":key[0],"view":key[1],"family":key[2],"created":len(rows),"matched":len(matched),"awaiting":len(rows)-len(matched),
                   "chosen_view_metrics":metrics(frozen),"chosen_view_thresholds":thresholds(frozen),
                   "original_ingest_labels":metrics([(r["initial_actual"],r["probability"]) for r in matched if r["initial_actual"] is not None]),
                   "matched_with_excluded_training_ids":sum(r["id"] not in active for r in matched),"same_id_family_comparisons":comparisons})
    cohort_ids={r["id"] for r in predictions if r["model_key"]=="primary_lr20_v2"}
    ingest={}
    for family in sorted({r["model_key"] for r in predictions}):
        points=[(truth[r["id"]],r["probability"]) for r in predictions if r["model_key"]==family and r["id"] in cohort_ids]
        ingest[family]={"all":metrics(points),"strict_thresholds":thresholds(points)}
    report={"created_at":datetime.now(timezone.utc).isoformat(),"source_sha256":hashlib.sha256(raw).hexdigest(),
            "source_complete":len(final),"source_success":sum(final.values()),"source_fail":len(final)-sum(final.values()),
            "source_pending":sum(y is None for y in labels.values()),"incomplete_tail":incomplete,
            "source_matches_active_ledger":final=={i:truth[i] for i in active},
            "source_not_ingested_count":len(set(final)-set(outcomes)),"source_label_mismatches":sum(final[i]!=truth[i] for i in set(final)&set(truth)),
            "latest_model_version":max(models),"latest_training_count":models[max(models)]["trained_count"],
            "ever_outcomes":len(outcomes),"active_outcomes":len(active),"ui_cohorts":ui,
            "ui_forecasts_matched_current_file":metrics([(final[r["id"]],r["probability"]) for r in source_matched]),
            "primary_ingestion_same_id_comparisons":ingest,"recent_batches":batches[-8:],
            "limitations":["Grades A/S were not recorded with UI forecasts. Grade precision cannot be reconstructed as actual selection evidence from probability alone.",
                            "UI log stores first eligible request, not necessarily last model/view used before payment. No payment timestamps or verified actions exist.",
                            "Current labels include corrections after initial ingestion. Frozen probabilities are retained exactly.",
                            "Historical performance retains excluded outcomes. Thresholds here are descriptive and not independent optimization results.",
                            "Wilson intervals assume independent Bernoulli cases; selected links may violate this assumption."]}
    report["zip_grade_audit"]=zip_grades(final,raw)
    report["candidate_audit"]=candidate_audit(raw)
    assert source.read_bytes()==raw,"Source changed during audit"
    (ROOT/"reports/current_rank_evidence.json").write_text(json.dumps(report,ensure_ascii=False,indent=2,allow_nan=False),encoding="utf-8")
    print(json.dumps({k:report[k] for k in ("source_complete","source_success","source_fail","source_matches_active_ledger","ui_cohorts")},ensure_ascii=False,indent=2))

if __name__=="__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
