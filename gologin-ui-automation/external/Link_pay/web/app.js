'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const PRIMARY_KEY = 'primary_lr20_v2';
  const RULE_KEY = 'shadow_rules_v1';
  const modelNames = {baseline: 'Tỷ lệ chung', adaptive_v4: 'V4 · tham chiếu', logistic: 'Trọng số · đối chiếu', primary_lr20_v2: 'Trọng số chính · chính sách mới'};
  const modelNotes = {baseline: 'Mốc tham chiếu', adaptive_v4: 'Quy tắc ký tự thứ 6 trước đây', logistic: 'Mô hình trọng số tham chiếu được chấm từ bản cũ', primary_lr20_v2: 'Logistic có dự phòng tỷ lệ chung; theo dõi từ khi nâng cấp'};
  modelNames[RULE_KEY] = 'Bộ luật mới · thử nghiệm';
  modelNotes[RULE_KEY] = 'Chạy song song, chưa dùng để lọc; không có điểm lịch sử được backfill';
  const stateLabels = {ready: 'Đã đồng bộ kết quả', waiting: 'Đang chờ file hoàn chỉnh', error: 'File chưa được tiếp nhận', missing: 'Chưa tìm thấy file kết quả', empty: 'Chưa có dữ liệu để học'};
  let latestStatus = null;
  let prediction = null;
  let busy = false;
  let statusBusy = false;
  let latestSync = null;
  let statusController = null;
  let predictController = null;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  const pct = value => finite(value) ? (100 * value).toLocaleString('vi-VN', {maximumFractionDigits: 1, minimumFractionDigits: 1}) + '%' : '—';
  const number = value => finite(value) ? value.toLocaleString('vi-VN') : '—';
  const decimal = value => finite(value) ? value.toLocaleString('vi-VN', {minimumFractionDigits: 4, maximumFractionDigits: 4}) : '—';
  const version = value => value === null || value === undefined ? '—' : 'v' + value;
  function localTime(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : new Intl.DateTimeFormat('vi-VN', {dateStyle: 'short', timeStyle: 'medium'}).format(date);
  }
  function setText(id, text) { $(id).textContent = text; }
  const displayedModel = () => ['primary', 'adaptive_v4', 'logistic'].includes($('prediction-model').value) ? $('prediction-model').value : 'primary';
  const responseModel = () => prediction ? prediction.model || {} : latestStatus && latestStatus.model || {};
  function primaryFamily(row) {
    if (row && row.primary_active_model) return row.primary_active_model;
    const model = responseModel();
    return model.active_model || (model.version === undefined ? 'logistic' : 'adaptive_v4');
  }
  const displayedFamily = row => displayedModel() === 'primary' ? primaryFamily(row) : displayedModel();
  function displayName(row) {
    if (displayedModel() !== 'primary') return modelNames[displayedModel()];
    const family = displayedFamily(row);
    return family === 'baseline' ? 'Tỷ lệ chung · dự phòng' : family === 'adaptive_v4' ? 'V4 · phiên bản cũ' : 'Trọng số · mô hình chính';
  }
  function primaryProbability(row) {
    if (Object.hasOwn(row, 'primary_probability')) return row.primary_probability;
    return primaryFamily(row) === 'logistic' ? row.logistic_probability : primaryFamily(row) === 'baseline' ? row.baseline_probability : row.probability;
  }
  function probabilityFor(row) {
    if (displayedModel() === 'logistic') return row.logistic_probability;
    if (displayedModel() === 'adaptive_v4') return row.probability;
    return primaryProbability(row);
  }
  function intervalFor(row) {
    if (displayedFamily(row) === 'logistic') return [null, null];
    if (displayedModel() === 'primary' && Object.hasOwn(row, 'primary_lower')) return [row.primary_lower, row.primary_upper];
    return displayedFamily(row) === 'adaptive_v4' ? [row.lower, row.upper] : [null, null];
  }
  const policyFor = row => row && row.primary_policy_id || responseModel().policy_id || 'legacy-v4';
  function thresholdPercent() {
    const value = $('selection-threshold').valueAsNumber;
    return finite(value) ? Math.min(100, Math.max(0, value)) : 60;
  }
  const thresholdText = () => thresholdPercent().toLocaleString('vi-VN') + '%';
  const selectedRow = row => row.valid && finite(probabilityFor(row)) && probabilityFor(row) > thresholdPercent() / 100;
  function renderModelChoice() {
    const family = displayedFamily();
    const logistic = family === 'logistic';
    const baseline = family === 'baseline';
    setText('model-title', displayName());
    setText('prediction-model-badge', displayedModel() === 'primary' ? baseline ? 'MÔ HÌNH CHÍNH · DỰ PHÒNG' : 'MÔ HÌNH CHÍNH' : 'ĐANG XEM · THAM CHIẾU');
    setText('prediction-model-description', logistic
      ? 'Ước tính từ 20 biến: ký tự thứ 6 và 4 tiêu chí phụ cố định. Trọng số có giới hạn L2 và được học lại từ các kết quả đang dùng trong file.'
      : baseline ? 'Chưa đủ hai loại kết quả để học logistic. Phiên bản này dùng tỷ lệ thành công chung có làm trơn, không phân biệt các ký tự trong ID.'
        : 'Ước tính từ số thành công và thất bại có cùng ký tự thứ 6 trong ID, với làm trơn để tránh kết luận 0% hoặc 100% từ ít mẫu.');
    setText('prediction-model-formula', logistic ? 'p = 1 / (1 + exp(−tổng trọng số))' : 'p = (thành công + 1) / (tổng mẫu + 2)');
    setText('prediction-model-note', logistic
      ? 'Chính sách chính mới cần được kiểm chứng trên các link tiếp theo. Khoảng Bayes của V4 không áp dụng cho mô hình trọng số.'
      : baseline ? 'Đây là chế độ dự phòng của chính sách chính. Khoảng 95% chỉ có điều kiện theo giả định Beta và chưa xác nhận xác suất thanh toán thực tế.'
        : 'V4 được giữ để đối chiếu. Nhóm ký tự chưa có mẫu dùng tỷ lệ chung và ghi rõ nguồn ước tính.');
    setText('only-selected-label', 'Chỉ xem trên ' + thresholdText());
    setText('copy-selected', 'Sao chép mục trên ' + thresholdText());
    setText('prediction-caption', 'Xác suất theo ' + displayName() + ' và dữ liệu tham chiếu cho từng link');
    const evidence = latestStatus?.evaluation?.ui_forecasts?.threshold_results;
    $('threshold-evidence').hidden = !Array.isArray(evidence);
    if (Array.isArray(evidence)) {
      const group = evidence.find(item => item.policy_id === policyFor() && item.view === displayedModel()
        && item.family === family && item.cutoff === thresholdPercent() / 100);
      const complete = group?.completed || 0;
      let message = 'Nhật ký giao diện với cùng mô hình và ngưỡng trên ' + thresholdText() + ' · ';
      message += complete ? 'thành công ' + group.success + '/' + complete + ' link đã biết kết quả.' : 'Chưa có kết quả hoàn tất.';
      if (group?.pending) message += ' Còn ' + group.pending + ' link chờ kết quả.';
      setText('threshold-evidence', message);
    }
  }
  function syncWarning(sync) {
    if (!sync || sync.state === 'ready') return '';
    const message = sync.message || stateLabels[sync.state] || 'Chưa đồng bộ xong file kết quả.';
    return 'Lưu ý: dự đoán dùng phiên bản đã tiếp nhận gần nhất. ' + message;
  }
  function updatePredictionWarning() {
    const messages = [];
    if (prediction && syncWarning(latestSync)) messages.push(syncWarning(latestSync));
    if (prediction && latestStatus && latestStatus.model && prediction.model && latestStatus.model.version > prediction.model.version) {
      messages.push('Đã có mô hình ' + version(latestStatus.model.version) + '. Bảng dưới vẫn giữ dự đoán từ ' + version(prediction.model.version) + '; bấm “Xem dự đoán” để tính lại.');
    }
    $('prediction-warning').hidden = messages.length === 0;
    setText('prediction-warning', messages.join(' '));
  }
  function renderStatus(data) {
    latestStatus = data;
    const sync = data.sync || {};
    latestSync = sync;
    const model = data.model || null;
    $('sync-panel').className = 'sync-panel state-' + (Object.hasOwn(stateLabels, sync.state) ? sync.state : 'waiting');
    setText('sync-title', stateLabels[sync.state] || 'Đang đọc trạng thái');
    setText('sync-message', sync.message || 'Bộ xử lý đang theo dõi file kết quả.');
    setText('source-path', data.source_path ? 'File kết quả: ' + data.source_path : '');
    setText('last-sync', 'Đồng bộ gần nhất: ' + localTime(sync.last_updated_at));
    const ingestionNotes = [];
    if (sync.duplicates) ingestionNotes.push(number(sync.duplicates) + ' dòng trùng đã bỏ qua');
    if (sync.pending_results) ingestionNotes.push(number(sync.pending_results) + ' link PENDING chưa học');
    setText('duplicate-count', ingestionNotes.join(' · '));
    setText('trained-count', model ? number(model.trained_count) : '0');
    setText('success-count', model ? number(model.success_count) : '0');
    setText('fail-count', model ? number(model.fail_count) : '0');
    setText('model-version', model ? version(model.version) : 'Chưa có');
    setText('model-policy-note', model ? (model.active_model === 'baseline' ? 'Tỷ lệ chung · dự phòng' : model.active_model === 'logistic' ? 'Trọng số · mô hình chính' : 'V4 · chính sách cũ') + ' · ' + (model.policy_id || 'legacy-v4') : 'Chưa có chính sách đã học');
    renderEvaluation(data.evaluation || {});
    renderForecastEvaluation(data.evaluation && data.evaluation.ui_forecasts || {});
    renderWeights(data.weights || {});
    renderRuleChallenger(data.rule_challenger || {}, data.evaluation || {});
    renderGroups(data.groups || []);
    updatePredictionWarning();
    renderModelChoice();
  }
  function renderForecastEvaluation(forecasts) {
    const created = forecasts.created_count || 0;
    const matched = forecasts.matched_count || 0;
    const pending = forecasts.pending_count || 0;
    setText('forecast-summary', created ? number(created) + ' link đã ghi dự đoán đầu tiên · ' + number(matched) + ' đã có kết quả · ' + number(pending) + ' chờ kết quả.' : 'Chưa có dự đoán đủ điều kiện được ghi nhận. Nhật ký này bắt đầu từ lần cập nhật hiện tại.');
    const selected = forecasts.selected_at_request_latest || {};
    const selectedSuccess = finite(selected.success_rate) && finite(selected.n) ? Math.round(selected.success_rate * selected.n) : 0;
    $('forecast-selected-summary').hidden = !(selected.n > 0);
    setText('forecast-selected-summary', 'Trong các link vượt ngưỡng đã đặt lúc gửi yêu cầu: ' + number(selectedSuccess) + ' / ' + number(selected.n || 0) + ' thành công (' + pct(selected.success_rate) + '). Ước tính trung bình ' + pct(selected.mean_probability) + '. Số mẫu này chưa xác minh ngưỡng chọn an toàn.');
    const body = document.createDocumentFragment();
    for (const cohort of Array.isArray(forecasts.policy_cohorts) ? forecasts.policy_cohorts : []) {
      const metrics = cohort.metrics || {};
      const tr = element('tr');
      const label = element('td');
      const requestedNames = {primary: 'Mô hình chính', adaptive_v4: 'V4 tham chiếu', logistic: 'Trọng số đối chiếu'};
      const familyNames = {baseline: 'Tỷ lệ chung dự phòng', adaptive_v4: 'Thống kê ký tự 6', logistic: 'Trọng số L2'};
      label.append(element('span', requestedNames[cohort.displayed_model] || 'Mô hình đã yêu cầu', 'model-name'), element('span', (familyNames[cohort.resolved_family] || '—') + ' · ' + (cohort.policy_id || '—'), 'model-note'));
      tr.append(label, element('td', number(metrics.n === undefined ? cohort.n || 0 : metrics.n)), element('td', pct(metrics.mean_probability)), element('td', pct(metrics.success_rate)), element('td', decimal(metrics.brier), 'numeric'), element('td', decimal(metrics.log_loss), 'numeric'));
      body.append(tr);
    }
    $('forecast-body').replaceChildren(body);
    $('forecast-table-wrap').hidden = !(matched > 0);
  }
  function renderEvaluation(evaluation) {
    const count = evaluation.count || 0;
    const batches = evaluation.batches || 0;
    setText('evaluated-count', count ? number(count) + ' mẫu · ' + number(batches) + ' lô mới' : 'Chưa có lô mới');
    $('evaluation-empty').hidden = count > 0;
    $('evaluation-table-wrap').hidden = count === 0;
    const original = $('original-labels').checked;
    const hasCurrent = evaluation.current_label_models && typeof evaluation.current_label_models === 'object';
    const models = !original && hasCurrent ? evaluation.current_label_models : evaluation.models || {};
    const revisionCount = evaluation.label_revision_count || 0;
    const excludedTraining = evaluation.excluded_training_count || 0;
    const excludedEvaluation = evaluation.excluded_evaluation_count || 0;
    const datasetEventCount = evaluation.dataset_event_count || 0;
    $('dataset-membership-notice').hidden = datasetEventCount === 0;
    setText('dataset-membership-notice', number(excludedTraining) + ' link đang được loại khỏi dữ liệu học. '
      + 'Bảng đánh giá vẫn tính toàn bộ lịch sử, gồm ' + number(excludedEvaluation) + ' link đã loại từng có dự đoán kiểm tra. '
      + 'Việc xóa link không xóa thất bại khỏi điểm đánh giá đã ghi nhận.');
    $('label-revision-notice').hidden = revisionCount === 0;
    setText('label-revision-notice', number(revisionCount) + ' lần cập nhật nhãn của ' + number(evaluation.corrected_ids_count || 0) + ' link đã được ghi lịch sử. '
      + number(evaluation.revised_evaluation_count || 0) + ' mẫu đánh giá hiện khác nhãn lúc tiếp nhận. Xác suất và phiên bản dự đoán cũ được giữ nguyên; các phiên bản sau từng học theo nhãn có sẵn lúc đó.');
    setText('evaluation-label-mode', original || !hasCurrent
      ? 'Đang xem: đánh giá trên toàn bộ lịch sử theo nhãn lúc tiếp nhận.'
      : excludedTraining ? 'Đang xem: toàn bộ lịch sử theo nhãn mới nhất đã tiếp nhận, gồm cả link đã loại khỏi dữ liệu học.'
        : revisionCount ? 'Đang xem: chấm lại dự đoán đã lưu theo nhãn hiện tại.' : 'Đang xem: đánh giá theo nhãn hiện tại trong file.');
    const body = document.createDocumentFragment();
    const sampleCounts = [];
    for (const key of ['baseline', 'adaptive_v4', 'logistic', PRIMARY_KEY, RULE_KEY]) {
      const row = models[key] || {};
      const tr = element('tr', undefined, key === PRIMARY_KEY ? 'primary-row' : key === 'adaptive_v4' ? 'reference-v4' : '');
      tr.dataset.modelKey = key;
      const label = element('td');
      label.append(element('span', modelNames[key], 'model-name'), element('span', modelNotes[key], 'model-note'));
      const over60 = row.over_60 || {};
      const precision = element('td', pct(over60.precision));
      if (finite(over60.n)) precision.append(element('div', number(over60.success || 0) + ' / ' + number(over60.n) + ' mục', 'cell-note'));
      else precision.append(element('div', 'Chưa có thống kê ngưỡng này', 'cell-note'));
      tr.append(label, element('td', number(row.n || 0)), element('td', pct(row.mean_probability)), element('td', pct(row.success_rate)), element('td', decimal(row.brier), 'numeric'), element('td', decimal(row.log_loss), 'numeric'), precision);
      body.append(tr);
      sampleCounts.push(row.n || 0);
    }
    $('evaluation-body').replaceChildren(body);
    const primaryCount = models[PRIMARY_KEY] && models[PRIMARY_KEY].n || 0;
    setText('primary-policy-note', 'Chính sách trọng số chính mới: ' + number(primaryCount) + ' mẫu được chấm từ khi phát hành. '
      + 'Các dự đoán trọng số tham chiếu trước đây vẫn được giữ riêng; không chuyển điểm cũ thành kiểm chứng của chính sách mới. '
      + 'Chính sách dùng tỷ lệ chung dự phòng khi chưa có đủ hai loại kết quả.');
    let note = 'Brier và log loss càng thấp càng tốt. Cột trên 60% dùng đúng điều kiện > 60%, độc lập với ngưỡng lọc bảng dự đoán. Tỷ lệ 100% từ một vài mẫu không phải bảo đảm cho link tiếp theo. Các link đã thử theo chính sách chọn điểm cao chưa đại diện cho những link chưa thử.';
    if (new Set(sampleCounts).size > 1) note += ' Số mẫu giữa các chính sách khác nhau: chưa thể so sánh trực tiếp; chính sách chính mới chỉ được chấm sau khi phát hành.';
    setText('evaluation-note', note);
    const active = models[PRIMARY_KEY] || {};
    const hasGap = active.n > 0 && finite(active.mean_probability) && finite(active.success_rate) && Math.abs(active.mean_probability - active.success_rate) > 1e-9;
    $('evaluation-calibration').hidden = !hasGap;
    setText('evaluation-calibration', 'Chính sách chính ước tính trung bình ' + pct(active.mean_probability) + ', trong khi kết quả thành công là ' + pct(active.success_rate) + ' trên ' + number(active.n || 0) + ' mẫu này. Mẫu còn ít; chênh lệch hai tỷ lệ chưa phải kết luận về độ hiệu chỉnh hay mọi link tương lai.');
    const recent = Array.isArray(evaluation.recent_batches) ? evaluation.recent_batches : [];
    const fragment = document.createDocumentFragment();
    for (const batch of recent) {
      const tr = element('tr');
      tr.append(element('td', localTime(batch.created_at)), element('td', number(batch.new_count)), element('td', version(batch.version_before)), element('td', version(batch.version_after)));
      fragment.append(tr);
    }
    $('batches-body').replaceChildren(fragment);
    $('batch-empty').hidden = recent.length > 0;
    $('batches-table-wrap').hidden = recent.length === 0;
    const revisions = Array.isArray(evaluation.recent_revisions) ? evaluation.recent_revisions : [];
    const revisedRows = document.createDocumentFragment();
    for (const revision of revisions) {
      const tr = element('tr');
      tr.append(element('td', localTime(revision.detected_at)), element('td', revision.masked_id || '—', 'numeric'),
        element('td', revision.old_actual ? 'Thành công' : 'Thất bại'), element('td', revision.new_actual ? 'Thành công' : 'Thất bại'),
        element('td', version(revision.version_before) + ' → ' + version(revision.version_after)));
      revisedRows.append(tr);
    }
    $('revisions-body').replaceChildren(revisedRows);
    $('revisions-details').hidden = revisionCount === 0;
    const datasetRows = document.createDocumentFragment();
    for (const event of Array.isArray(evaluation.recent_dataset_events) ? evaluation.recent_dataset_events : []) {
      const tr = element('tr');
      tr.append(element('td', localTime(event.detected_at)), element('td', event.masked_id || '—', 'numeric'),
        element('td', event.action === 'restored' ? 'Khôi phục vào dữ liệu học' : 'Loại khỏi dữ liệu học'),
        element('td', version(event.version_before) + ' → ' + version(event.version_after)));
      datasetRows.append(tr);
    }
    $('dataset-events-body').replaceChildren(datasetRows);
    $('dataset-events-details').hidden = datasetEventCount === 0;
  }
  function renderWeights(weights) {
    setText('weights-message', weights.available ? 'Trọng số logistic được học lại sau mỗi lô kết quả hợp lệ, có giới hạn L2 để giảm khớp nhiễu. Chính sách chính mới vẫn cần kiểm chứng bằng các kết quả tiếp theo.' : latestStatus && latestStatus.model ? 'Chưa đủ dữ liệu hai loại kết quả để học trọng số; chính sách chính dùng tỷ lệ chung dự phòng.' : 'Chưa có dữ liệu hoàn chỉnh để học trọng số hoặc ước tính tỷ lệ thành công.');
    setText('weight-intercept', 'Hệ số nền: ' + decimal(weights.intercept) + ' · C = ' + (finite(weights.C) ? weights.C.toLocaleString('vi-VN') : '0,1') + ' · Định nghĩa: ' + (weights.feature_schema || latestStatus && latestStatus.model && latestStatus.model.feature_schema || 'legacy20-v1'));
    const fragment = document.createDocumentFragment();
    for (const feature of Array.isArray(weights.features) ? weights.features : []) {
      const tr = element('tr');
      tr.append(element('td', feature.label || feature.name), element('td', decimal(feature.coefficient)));
      fragment.append(tr);
    }
    $('weights-body').replaceChildren(fragment);
    $('weights-table-wrap').hidden = !weights.available;
  }
  function renderRuleChallenger(challenger, evaluation) {
    const count = Array.isArray(challenger.rules) ? challenger.rules.length : 0;
    setText('rule-lab-summary', number(challenger.bank_size || 1927) + ' quy tắc khảo sát · '
      + number(count) + ' quy tắc được chọn trong phiên bản hiện tại · C = ' + decimal(challenger.C) + '. '
      + (challenger.available ? 'Chấm song song; bộ lọc vẫn dùng mô hình chính.' : 'Chưa có bộ luật đã fit; chờ đồng bộ dữ liệu đủ điều kiện.'));
    const metric = evaluation.current_label_models?.[RULE_KEY] || {};
    const ui = evaluation.ui_forecasts?.rule_challenger || {};
    setText('rule-lab-evaluation', 'Đối chiếu mới từ lúc bổ sung bộ luật: ' + number(metric.n || 0)
      + ' mẫu lúc tiếp nhận, Brier ' + decimal(metric.brier) + '. Nhật ký giao diện: '
      + number(ui.metrics?.n || 0) + ' đã có kết quả, ' + number(ui.pending || 0) + ' đang chờ. Các dự đoán cũ không được tính vào nhóm đánh giá mới này.');
    const fragment = document.createDocumentFragment();
    for (const rule of challenger.rules || []) {
      const tr = element('tr');
      tr.append(element('td', rule.label || rule.name), element('td', decimal(rule.coefficient)));
      fragment.append(tr);
    }
    $('rule-lab-weights').replaceChildren(fragment);
    $('rule-lab-weights-wrap').hidden = !challenger.available;
  }
  function renderGroups(groups) {
    const fragment = document.createDocumentFragment();
    for (const group of Array.isArray(groups) ? groups : []) {
      const tr = element('tr');
      tr.append(element('td', group.character, 'numeric'), element('td', number(group.n)), element('td', number(group.success)), element('td', number(group.fail)), element('td', pct(group.probability)), element('td', finite(group.lower) && finite(group.upper) ? pct(group.lower) + ' – ' + pct(group.upper) : 'Chưa có mẫu'));
      fragment.append(tr);
    }
    if (!fragment.childNodes.length) {
      const tr = element('tr');
      const td = element('td', 'Chưa có thống kê nhóm.', 'muted');
      td.colSpan = 6;
      tr.append(td);
      fragment.append(tr);
    }
    $('groups-body').replaceChildren(fragment);
  }
  async function fetchJSON(url, options, timeout) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    if (options && options.method === 'POST') predictController = controller;
    else statusController = controller;
    try {
      const response = await fetch(url, {...options, signal: controller.signal, cache: 'no-store', credentials: 'same-origin'});
      let data;
      try { data = await response.json(); } catch (_) { throw new Error('Bộ xử lý trả về dữ liệu không hợp lệ.'); }
      if (!response.ok) throw new Error(data.error || data.message || 'Yêu cầu thất bại (' + response.status + ').');
      return data;
    } finally { clearTimeout(timer); }
  }
  async function refreshStatus() {
    if (statusBusy) return;
    statusBusy = true;
    $('refresh-status').disabled = true;
    try {
      const data = await fetchJSON('/api/status', {method: 'GET'}, 8000);
      if (!data || data.api_version !== 1 || !data.sync) throw new Error('Trạng thái bộ xử lý không đúng định dạng V5.');
      $('connection-warning').hidden = true;
      renderStatus(data);
    } catch (error) {
      $('connection-warning').hidden = false;
      setText('connection-warning', 'Mất kết nối với bộ xử lý cục bộ. Dữ liệu và mô hình đang hiển thị có thể đã cũ. Kiểm tra cửa sổ chạy Python rồi bấm “Làm mới trạng thái”. ' + (error.name === 'AbortError' ? 'Yêu cầu đã quá thời gian chờ.' : error.message));
    } finally {
      statusBusy = false;
      $('refresh-status').disabled = false;
    }
  }
  function currentRows() {
    const rows = prediction && Array.isArray(prediction.rows) ? prediction.rows.slice() : [];
    const filtered = $('only-selected').checked ? rows.filter(selectedRow) : rows;
    if ($('sort-order').value === 'probability') filtered.sort((a, b) => (finite(probabilityFor(b)) ? probabilityFor(b) : -1) - (finite(probabilityFor(a)) ? probabilityFor(a) : -1) || a.index - b.index);
    return filtered;
  }
  function renderPredictions() {
    renderModelChoice();
    const allRows = prediction && Array.isArray(prediction.rows) ? prediction.rows : [];
    const rows = currentRows();
    const fragment = document.createDocumentFragment();
    for (const row of rows) {
      const tr = element('tr');
      const probability = element('td');
      const identity = element('td');
      const reference = element('td', undefined, 'cell-limit');
      const comparison = element('td');
      const notes = element('td', undefined, 'cell-limit');
      if (!row.valid) {
        probability.append(element('div', '—', 'probability'), element('div', 'Sai định dạng', 'cell-note error-text'));
        identity.append(element('span', row.input, 'source-text'));
        reference.append(element('span', row.error || 'Không đọc được link hoặc ID.', 'error-text'));
        comparison.textContent = '—';
        notes.textContent = 'Dòng ' + row.index;
      } else {
        const displayedProbability = probabilityFor(row);
        const family = displayedFamily(row);
        const logistic = family === 'logistic';
        const [lower, upper] = intervalFor(row);
        probability.append(element('div', pct(displayedProbability), 'probability'));
        probability.append(element('div', finite(displayedProbability) ? displayName(row) : 'Mô hình này chưa có ước tính', 'cell-note'));
        if (finite(lower) && finite(upper)) probability.append(element('div', 'Khoảng 95%*: ' + pct(lower) + ' – ' + pct(upper), 'cell-note'));
        if (logistic) probability.append(element('div', 'Chưa có khoảng bất định cho mô hình này.', 'cell-note'));
        identity.append(element('div', row.id, 'id-text'));
        const source = element('span', row.input, 'source-text');
        source.title = row.input;
        identity.append(source);
        if (typeof row.known_outcome === 'boolean') identity.append(element('span', 'Đã có kết quả lịch sử', 'badge'));
        if (row.excluded_history) identity.append(element('span', 'Đã loại khỏi dữ liệu học', 'badge warning'));
        if (logistic) {
          reference.append(element('div', 'Trọng số từ ' + number(prediction.model && prediction.model.trained_count) + ' mẫu đã học'));
          if (row.logistic_explanation) {
            const box = element('details');
            box.append(element('summary', 'Xem từng tiêu chí'));
            box.append(element('div', 'Hệ số nền: ' + decimal(row.logistic_explanation.intercept), 'cell-note'));
            for (const term of row.logistic_explanation.terms) {
              const detail = term.matched ? decimal(term.contribution) : 'không khớp (0)';
              box.append(element('div', term.label + ': ' + detail, 'cell-note'));
            }
            box.append(element('div', 'Các số cộng vào log-odds trước khi quy đổi sang %.', 'cell-note'));
            reference.append(box);
          }
          if (!finite(displayedProbability)) reference.append(element('span', 'Cần dữ liệu có cả thành công và thất bại.', 'cell-note'));
        } else if (family === 'baseline' || row.source === 'global') {
          reference.append(element('div', 'Dùng tỷ lệ thành công chung'));
          reference.append(element('div', family === 'baseline' ? 'Chế độ dự phòng: chưa có đủ hai loại kết quả để học trọng số.' : 'Ký tự thứ 6 = ' + row.sixth + ' chưa có quan sát riêng.', 'cell-note'));
        } else {
          reference.append(element('div', 'Ký tự thứ 6 = ' + row.sixth));
          reference.append(element('div', number(row.success) + ' thành công / ' + number(row.fail) + ' thất bại · ' + number(row.support) + ' mẫu', 'cell-note'));
          if (row.support === 1) reference.append(element('span', 'Ít dữ liệu: chỉ 1 mẫu', 'badge warning'));
        }
        comparison.append(element('div', 'Chính sách chính: ' + pct(primaryProbability(row)), 'comparison'), element('div', 'V4: ' + pct(row.probability), 'comparison'), element('div', 'Tỷ lệ chung: ' + pct(row.baseline_probability), 'comparison'), element('div', 'Trọng số tham chiếu: ' + pct(row.logistic_probability), 'comparison'));
        comparison.append(element('div', 'Bộ luật thử nghiệm: ' + pct(row.rule_challenger_probability), 'comparison'));
        if (row.rule_challenger_explanation) {
          const box = element('details');
          box.append(element('summary', 'Xem các luật thử nghiệm'));
          box.append(element('div', 'Hệ số nền: ' + decimal(row.rule_challenger_explanation.intercept), 'cell-note'));
          for (const term of row.rule_challenger_explanation.terms) {
            box.append(element('div', term.label + ': ' + (term.matched ? decimal(term.contribution) : 'không khớp (0)'), 'cell-note'));
          }
          box.append(element('div', 'Đây là log-odds của mô hình chạy song song, chưa dùng để chọn link.', 'cell-note'));
          comparison.append(box);
        }
        if (typeof row.known_outcome === 'boolean') {
          notes.append(element('div', 'Thực tế đã ghi: ' + (row.known_outcome ? 'thành công' : 'thất bại')));
          notes.append(element('div', 'Link đã nằm trong dữ liệu học; không phải mẫu kiểm tra mới.', 'cell-note'));
        } else if (row.excluded_history) {
          notes.append(element('div', 'Link này đã được loại khỏi dữ liệu học.'));
          notes.append(element('div', 'Lịch sử vẫn được lưu; thêm lại cùng ID không tạo mẫu kiểm tra mới.', 'cell-note'));
        } else {
          notes.append(element('div', finite(displayedProbability) ? (selectedRow(row) ? 'Ước tính trên ' : 'Ước tính không vượt ') + thresholdText() : 'Chưa có ước tính từ mô hình đang xem'));
          notes.append(element('div', 'Kết quả thực tế chỉ được học khi bạn append vào file.', 'cell-note'));
        }
        notes.append(element('div', 'Dòng ' + row.index + ' · ' + version(row.model_version), 'cell-note'));
      }
      tr.append(probability, identity, reference, comparison, notes);
      fragment.append(tr);
    }
    $('prediction-body').replaceChildren(fragment);
    $('prediction-table-wrap').hidden = rows.length === 0;
    $('results-empty').hidden = rows.length > 0;
    setText('empty-message', allRows.length ? 'Không có mục nào đạt điều kiện lọc theo ' + displayName() + '. Bỏ chọn “Chỉ xem trên ' + thresholdText() + '” để xem tất cả.' : 'Mỗi dự đoán sẽ ghi rõ phiên bản mô hình và số mẫu tham chiếu.');
    const validCount = allRows.filter(row => row.valid).length;
    const knownCount = allRows.filter(row => row.valid && typeof row.known_outcome === 'boolean').length;
    setText('result-summary', allRows.length ? number(allRows.length) + ' dòng · ' + number(validCount) + ' hợp lệ · ' + number(allRows.length - validCount) + ' lỗi · ' + number(knownCount) + ' đã có kết quả · đang hiện ' + number(rows.length) : 'Chưa có dự đoán. Dán link và bấm “Xem dự đoán”.');
    const selected = allRows.filter(selectedRow);
    $('copy-selected').disabled = selected.length === 0;
    $('export-csv').disabled = allRows.length === 0;
    if (prediction) {
      const timestamp = allRows.find(row => row.predicted_at);
      setText('result-stamp', 'Đang xem ' + displayName() + ' · chính sách ' + policyFor() + ' từ ' + version(prediction.model && prediction.model.version) + ' · ' + number(prediction.model && prediction.model.trained_count) + ' mẫu đã học · lúc ' + localTime(timestamp && timestamp.predicted_at) + '. Nhập tại đây không cập nhật dữ liệu học.');
    } else setText('result-stamp', '');
    updatePredictionWarning();
  }
  async function submitPrediction(event) {
    if (event) event.preventDefault();
    if (busy) return;
    const text = $('links').value;
    if (!text.trim()) { setText('request-state', 'Hãy nhập ít nhất một link hoặc ID.'); $('links').focus(); return; }
    const lineCount = text.split(/\r?\n/).filter(line => line.trim()).length;
    if (lineCount > 1000 || new TextEncoder().encode(text).length > 262144) {
      setText('request-state', 'Mỗi lần nhập tối đa 1.000 dòng và 256 KB.');
      return;
    }
    busy = true;
    $('predict-button').disabled = true;
    $('clear-input').disabled = true;
    $('predict-form').setAttribute('aria-busy', 'true');
    setText('request-state', 'Đang tính từ phiên bản mô hình hiện có…');
    setText('copy-status', '');
    try {
      const requestedView = displayedModel();
      const requestedThreshold = thresholdPercent() / 100;
      const data = await fetchJSON('/api/predict', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({text, displayed_model: requestedView, selection_threshold: requestedThreshold})}, 20000);
      if (!data || !Array.isArray(data.rows)) throw new Error('Dữ liệu dự đoán không đúng định dạng.');
      prediction = data;
      latestSync = data.sync || latestSync;
      renderPredictions();
      const forecastLog = data.forecast_log || null;
      const logWarning = forecastLog && ['error', 'unverified'].includes(forecastLog.state);
      $('forecast-warning').hidden = !logWarning;
      setText('forecast-warning', logWarning ? 'Đã tính dự đoán, nhưng nhật ký chưa được xác minh hoặc chưa lưu được: ' + (forecastLog.message || 'Hãy kiểm tra file kết quả.') : '');
      setText('request-state', forecastLog && forecastLog.message ? 'Đã tính xong. ' + forecastLog.message : 'Đã tính xong.');
      await refreshStatus();
    } catch (error) {
      setText('request-state', (error.name === 'AbortError' ? 'Yêu cầu quá thời gian chờ.' : error.message) + ' Nội dung nhập và kết quả trước vẫn được giữ.');
    } finally {
      busy = false;
      $('predict-button').disabled = false;
      $('clear-input').disabled = false;
      $('predict-form').removeAttribute('aria-busy');
    }
  }
  function safeCSV(value) {
    let text = value === null || value === undefined ? '' : String(value);
    if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }
  function exportCSV() {
    if (!prediction) return;
    const rows = currentRows();
    const header = ['Dong', 'Input', 'ID', 'Hop_le', 'Loi', 'Mo_hinh_dang_xem', 'Xac_suat_dang_xem_0to1', 'Nguong_loc_0to1_dieu_kien_lon_hon', 'Xac_suat_V4', 'Khoang95_V4_duoi', 'Khoang95_V4_tren', 'Ty_le_chung', 'Trong_so_tham_chieu', 'Ky_tu_6', 'So_mau_nhom_V4', 'Nguon_uoc_tinh_V4', 'Ket_qua_da_biet', 'Phien_ban', 'Thoi_diem_du_doan', 'Chinh_sach_chinh', 'Thuat_toan_chinh', 'Xac_suat_chinh_0to1', 'Thuat_toan_dang_xem', 'Khoang95_dang_xem_duoi', 'Khoang95_dang_xem_tren', 'Xac_suat_bo_luat_chay_song_song_0to1'];
    const body = rows.map(row => {
      const [lower, upper] = intervalFor(row);
      const logistic = displayedFamily(row) === 'logistic';
      return [row.index, row.input, row.id, row.valid, row.error, displayedModel(), probabilityFor(row), thresholdPercent() / 100, row.probability, logistic ? '' : row.lower, logistic ? '' : row.upper, row.baseline_probability, row.logistic_probability, row.sixth, row.support, row.source, typeof row.known_outcome === 'boolean' ? (row.known_outcome ? 'SUCCESS' : 'FAIL') : '', row.model_version, row.predicted_at, policyFor(row), primaryFamily(row), primaryProbability(row), displayedFamily(row), lower, upper, row.rule_challenger_probability];
    });
    const csv = '\ufeff' + [header, ...body].map(row => row.map(safeCSV).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], {type: 'text/csv;charset=utf-8'}));
    const anchor = element('a');
    anchor.href = url;
    anchor.download = 'link_pay_v6_' + displayedModel() + '_' + (prediction.model ? prediction.model.version : 'no_model') + '.csv';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    setText('copy-status', 'Đã xuất ' + number(rows.length) + ' dòng đang hiển thị; xác suất trong CSV có đơn vị từ 0 đến 1.');
  }
  async function copySelected() {
    if (!prediction) return;
    const selected = prediction.rows.filter(selectedRow);
    const text = selected.map(row => (row.input || ('oaics_' + row.id)).replace(/\s+(?:X|SUCCESS|FAIL|PENDING|\?)\s*$/i, '').trim()).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setText('copy-status', 'Đã sao chép ' + number(selected.length) + ' mục có ước tính trên ' + thresholdText() + ' theo ' + displayName() + '. Đây không phải bảo đảm thành công.');
    } catch (_) {
      setText('copy-status', 'Trình duyệt chưa cho phép sao chép. Bạn có thể xuất CSV hoặc sao chép trực tiếp từ bảng.');
    }
  }
  $('predict-form').addEventListener('submit', submitPrediction);
  $('links').addEventListener('keydown', event => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') submitPrediction(event); });
  $('clear-input').addEventListener('click', () => {
    $('links').value = '';
    prediction = null;
    $('only-selected').checked = false;
    setText('request-state', '');
    setText('copy-status', '');
    $('forecast-warning').hidden = true;
    renderPredictions();
    $('links').focus();
  });
  $('only-selected').addEventListener('change', renderPredictions);
  $('prediction-model').addEventListener('change', () => { setText('copy-status', ''); renderPredictions(); });
  $('selection-threshold').addEventListener('change', () => {
    $('selection-threshold').value = String(thresholdPercent());
    setText('copy-status', '');
    renderPredictions();
  });
  $('original-labels').addEventListener('change', () => renderEvaluation(latestStatus && latestStatus.evaluation || {}));
  $('sort-order').addEventListener('change', renderPredictions);
  $('export-csv').addEventListener('click', exportCSV);
  $('copy-selected').addEventListener('click', copySelected);
  $('refresh-status').addEventListener('click', refreshStatus);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshStatus(); });
  window.addEventListener('pagehide', () => { if (statusController) statusController.abort(); if (predictController) predictController.abort(); });
  renderPredictions();
  refreshStatus();
  setInterval(() => { if (!document.hidden) refreshStatus(); }, 3000);
})();
