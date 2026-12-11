from urllib.parse import unquote

from app.auth import issue_token
from app.db import Session
from app.models import User
from app.review_report import summarize
from app.reviewer import UnsupportedAttachmentType
from app.schemas import ReviewVerdict
from app.worker import process_once
from test_workflow import workbook_bytes


ATTACHED = {"附件链接": "https://intranet.example/a.jpg", "判据门限": ">"}


def row(result, *, note="", status="needs_review", fields=ATTACHED, raw=None):
    return fields, fields, raw, status, result, note


def test_note_overrides_result_and_first_matching_keyword_wins():
    summary = summarize([
        row("通过", status="passed"),
        row("待人工确认", note="通过，关键词错误"),
        row("未通过", status="failed"),
        row("通过", note="关键词错误"),
        row("待人工确认", note="AI 判断错误"),
        row("通过", note="推动完善关键词规范"),
        row("缺少关键词", note=" \n ", status="missing_keyword"),
        row("ai 没有读出数值"),
        row("通过", note="万用表测电压"),
        row("待审查", status="pending"),
    ])
    assert summary.total == summary.supported == summary.valid == 10
    assert summary.details == {
        "通过": {"完全通过": 1, "通过，关键词错误": 1, "未通过": 1},
        "未通过": {"关键词错误": 1, "AI 判断错误": 1},
        "规范待优化": {"推动完善关键词规范": 1},
        "配置待完善": {"缺少关键词": 1},
        "AI 工具待优化": {"ai 没有读出数值": 1},
        "其他": {"万用表测电压": 1, "待审查": 1},
    }


def test_scope_and_coverage_use_separate_denominators():
    summary = summarize([
        row("待审查", status="pending", fields={**ATTACHED, "判据门限": "观察波形"}),
        row("缺少附件", fields={}),
        row("执行失败", status="error", raw={"error_type": UnsupportedAttachmentType.__name__}),
        row("附件类型不支持"),
        row("通过", note="完全通过", status="passed"),
        row("通过", note="数据填写错误", status="passed"),
        row("判断错误", note="数据填写错误", status="failed"),
        row("未读出数值", note="AI 没有读出数值"),
        row("推动完善数据规范", note="推动完善数据规范"),
        row("通过", status="passed"),
        row("缺少关键词", status="missing_keyword"),
        row("判断错误", note="关键词错误", status="failed"),
        row("待审查", status="pending"),
        row("演示模式", raw={"demo": True}),
    ])
    assert (summary.total, summary.supported, summary.valid) == (14, 13, 10)
    assert summary.covered == 6
    assert sum(details.total() for details in summary.details.values()) == summary.valid


def test_download_uses_selected_history_with_inherited_items_and_current_notes(client, headers, monkeypatch):
    owner, admin = headers(), headers("admin")
    with Session() as db:
        other = User(username="other", role="user")
        db.add(other)
        db.commit()
        outsider = {"Authorization": "Bearer " + issue_token(other)}
    filename = "D项目<&>.xlsx"
    response = client.post("/api/reports", headers=owner, files={"file": (filename, workbook_bytes())})
    assert response.status_code == 201, response.text
    base = f'/api/reports/{response.json()["id"]}/runs'
    first = client.post(base, headers=owner).json()
    first_url = f'/api/runs/{first["id"]}/export-report'
    assert client.get(first_url, headers=owner).status_code == 409
    assert client.get(first_url, headers=outsider).status_code == 404

    monkeypatch.setattr("app.worker.review", lambda *args: (ReviewVerdict(status="passed", explanation="通过"), {}))
    assert process_once()
    results_url = f'/api/runs/{first["id"]}/results'
    item, retained, _ = client.get(results_url, headers=owner).json()
    state = {"run_id": first["id"], "state": "pending", "revision": item["review_revision"],
             "reviewed_revision": item["reviewed_revision"]}
    assert client.patch(f'/api/items/{item["item_id"]}/review-state', headers=owner, json=state).status_code == 200
    second = client.post(base, headers=owner, json={"selection_mode": "missing", "base_run_id": first["id"]}).json()
    assert second["total"] == 1
    monkeypatch.setattr("app.worker.review", lambda *args: (ReviewVerdict(status="failed", explanation="数据填写错误"), {}))
    assert process_once()
    assert client.delete(f'/api/runs/{first["id"]}', headers=owner).status_code == 200
    assert client.patch(f'/api/items/{item["item_id"]}/note', headers=owner,
                        json={"note": "推动规范 <script>alert(1)</script>", "version": 0}).status_code == 200

    report_url = f'/api/runs/{second["id"]}/export-report'
    response = client.get(report_url, headers=admin)
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "text/html; charset=utf-8"
    batch = second["id"][:8]
    assert unquote(response.headers["content-disposition"]) == f"attachment; filename*=utf-8''D项目<&>-审查报告-{batch}.html"
    assert f"D项目&lt;&amp;&gt;.xlsx / {batch}" in response.text
    assert "有效检查项 3 项，其中 2 项通过，占 66.67%" in response.text
    assert "推动规范 &lt;script&gt;alert(1)&lt;/script&gt;" in response.text
    assert "<script>" not in response.text
    assert "数据填写错误" not in response.text
    assert "已有分类明细" not in response.text
    assert '<h3>AI 审查准确率</h3><strong class="green">100.00%</strong>' in response.text
    assert "<p>2 ÷ 2</p>" in response.text
    assert client.get(first_url, headers=owner).status_code == 404

    assert client.patch(f'/api/items/{item["item_id"]}/note', headers=owner,
                        json={"note": "数据填写错误", "version": 1}).status_code == 200
    assert client.patch(f'/api/items/{retained["item_id"]}/note', headers=owner,
                        json={"note": "AI 没有读出数值", "version": 0}).status_code == 200
    response = client.get(report_url, headers=owner)
    assert response.status_code == 200, response.text
    assert '<h3>AI 审查准确率</h3><strong class="green">66.67%</strong>' in response.text
    assert "<p>2 ÷ 3</p>" in response.text
