"""Summarize one review history and render a self-contained HTML download."""
from collections import Counter
from dataclasses import dataclass, field
from html import escape
from pathlib import Path
from string import Template

from .models import Item, ItemNote, Result
from .review_display import display_query
from .reviewer import UnsupportedAttachmentType, preliminary_exclusion


# Match in order. Each effective note or result belongs to one category.
CATEGORIES = (
    ("通过", ("通过",), "#236955"),
    ("未通过", ("错误",), "#A8473E"),
    ("规范待优化", ("推动", "规范"), "#526F8A"),
    ("配置待完善", ("关键词",), "#846C43"),
    ("AI 工具待优化", ("ai",), "#6C6086"),
    ("其他", (), "#788895"),
)
INVALID_ATTACHMENTS = ("缺少附件", "附件类型不支持", "附件格式不支持", "附件格式不符合要求")
KEYWORD_PROBLEMS = ("关键词错误", "缺少关键词")
AI_CONCLUSIONS = {"passed", "failed", "needs_review"}
TEMPLATE = Template((Path(__file__).parent / "templates" / "review_report.html").read_text(encoding="utf-8"))


@dataclass
class Summary:
    total: int = 0
    supported: int = 0
    valid: int = 0
    covered: int = 0
    details: dict[str, Counter[str]] = field(default_factory=lambda: {name: Counter() for name, _, _ in CATEGORIES})


def category_for(text: str) -> str:
    normalized = text.casefold()
    for name, keywords, _ in CATEGORIES:
        if not keywords or any(word in normalized for word in keywords):
            return name


def summarize(rows) -> Summary:
    summary = Summary()
    for original, fields, raw, status, result, note in rows:
        raw = raw or {}
        text = (note or "").strip() or result.strip()
        exclusion = preliminary_exclusion(fields if fields is not None else original)
        summary.total += 1
        if exclusion == "subjective" or "主观类" in text:
            continue
        summary.supported += 1
        if (exclusion == "missing_attachment" or any(reason in text for reason in INVALID_ATTACHMENTS)
                or raw.get("error_type") == UnsupportedAttachmentType.__name__):
            continue

        summary.valid += 1
        category = category_for(text)
        detail = "完全通过" if text == "通过" else text or "待审查"
        summary.details[category][detail] += 1

        if (status not in AI_CONCLUSIONS or raw.get("system") is True or raw.get("demo") is True
                or any(problem in text for problem in KEYWORD_PROBLEMS)):
            continue
        summary.covered += 1
    return summary


def percent(count: int, total: int) -> str:
    if not total:
        return "—"
    return f"{count / total:.2%}"


def meter(count: int, total: int, color: str) -> str:
    width = 100 * count / total if total else 0
    return f'<div class="meter" aria-hidden="true"><span style="width:{width:.4f}%;background:{color}"></span></div>'


def render_category(name: str, color: str, details: Counter[str], valid: int) -> str:
    count = details.total()
    lines = sorted(details.items(), key=lambda entry: (-entry[1], entry[0]))
    items = "".join(
        f'<li><span>{escape(label)}</span><span>{number:,} 项 / {percent(number, count)}</span></li>'
        for label, number in lines
    )
    return f"""
      <tr>
        <th scope="row">
          <div class="group-summary"><span>{name}</span><span>{count:,}</span><span>{percent(count, valid)}</span></div>
          {meter(count, valid, color)}
        </th>
        <td>{f'<ul>{items}</ul>' if items else '<span class="muted">—</span>'}</td>
      </tr>"""


def render_review_report(db, run, filename: str) -> str:
    query, status, label = display_query(run)
    rows = db.execute(query.with_only_columns(Item.original, Result.fields, Result.raw, status, label, ItemNote.note))
    summary = summarize(rows)
    total, supported, valid = summary.total, summary.supported, summary.valid
    passed = summary.details["通过"].total()
    accuracy_numerator = passed + summary.details["未通过"].total()
    ai_issues = summary.details["AI 工具待优化"].total()
    accuracy_denominator = accuracy_numerator + ai_issues
    scope_rows = "".join(f"""
        <div class="scope-row">
          <b>{name}</b>
          {meter(count, total, color)}
          <span>{count:,} 项 / {percent(count, total)}</span>
        </div>""" for name, count, color in (
            ("全部检查项", total, "#385774"),
            ("支持的检查项", supported, "#477C87"),
            ("有效检查项", valid, "#26745F"),
        ))
    return TEMPLATE.substitute(
        filename=escape(filename),
        batch=escape(run.id[:8]),
        total=f"{total:,}",
        supported=f"{supported:,}",
        valid=f"{valid:,}",
        overview=(f"有效检查项 {valid:,} 项，其中 {passed:,} 项通过，占 {percent(passed, valid)}。"
                  if valid else "本批次有效检查项 0 项。"),
        supported_share=percent(supported, total),
        valid_share=percent(valid, total),
        scope_rows=scope_rows,
        subjective=f"{total - supported:,}",
        subjective_share=percent(total - supported, total),
        invalid_attachment=f"{supported - valid:,}",
        invalid_attachment_share=percent(supported - valid, supported),
        valid_of_supported=percent(valid, supported),
        category_rows="".join(render_category(name, color, summary.details[name], valid)
                              for name, _, color in CATEGORIES),
        covered=f"{summary.covered:,}",
        coverage=percent(summary.covered, valid),
        coverage_of_total=percent(summary.covered, total),
        accuracy=percent(accuracy_numerator, accuracy_denominator),
        accuracy_numerator=f"{accuracy_numerator:,}",
        accuracy_denominator=f"{accuracy_denominator:,}",
        ai_issues=f"{ai_issues:,}",
    )
