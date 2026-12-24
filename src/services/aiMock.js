import { ruleMapHeaders } from '../lib/fields.js';

// Fake AI answers for XAI_API_KEY=mock, so the whole flow can be tried and tested for free.
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function pick(prompt, label) {
  const m = prompt.match(new RegExp(`${label}:\\s*(.*)`));
  return m ? m[1].trim() : '';
}

export async function mockResponse(task, prompt) {
  await wait(300);
  const usage = { input_tokens: 900, output_tokens: 350, search_calls: task === 'research_company' || task === 'research_person' ? 3 : 0 };

  if (task === 'research_person') {
    const name = pick(prompt, 'Name');
    const li = pick(prompt, 'LinkedIn');
    if (/notfound/i.test(li) || /notfound/i.test(name)) {
      return { text: JSON.stringify({ found: false, note: 'No public profile found (mock).', confidence: 'low' }), citations: [], usage };
    }
    return {
      text: JSON.stringify({
        found: true, name, headline: `${pick(prompt, 'Job title') || 'Operations lead'} at ${pick(prompt, 'Company')} (mock)`,
        current_role: pick(prompt, 'Job title') || 'Operations lead', current_company: pick(prompt, 'Company'), location: 'Austin, TX (mock)',
        background: `${name} has 10 years in healthcare operations (mock).`,
        recent_activity: [`Posted about reducing admin work for nurses (mock, ${li})`],
        interests: ['care coordination', 'automation'],
        talking_points: ['Daily call lists save coordinators time (mock)'],
        personal_line: `Your recent post about cutting admin work for nurses stuck with me (mock).`,
        confidence: 'high', note: 'Public profile snippet found (mock).',
      }),
      citations: li && li !== 'none' ? [li] : [], usage,
    };
  }

  if (task === 'map_headers') {
    const headers = JSON.parse(prompt.match(/Headers: (\[.*\])/)[1]);
    return { text: JSON.stringify({ mapping: ruleMapHeaders(headers) }), citations: [], usage };
  }

  if (task === 'research_company') {
    const name = pick(prompt, 'Name') || 'the company';
    if (/unknown-co|notfound/i.test(name)) {
      return { text: JSON.stringify({ found: false, summary: `Searched for "${name}" but found no reliable information.`, fit: 'low', fit_reason: 'not found' }), citations: [], usage };
    }
    const site = pick(prompt, 'Website');
    return {
      text: '```json\n' + JSON.stringify({
        found: true,
        summary: `${name} is a mid-sized organisation that serves clients in its region (mock research; read ${pick(prompt, 'Pages read from their website') || 0} pages${/Track patient minutes in Excel/.test(prompt) ? ', saw the Excel job post' : ''}).`,
        industry: 'Healthcare services',
        location: 'United States',
        size: '20-50 employees',
        signals: [`${name} is hiring a care coordinator (mock)`, 'Recently opened a second location (mock)'],
        operations: {
          services: `${name} provides outpatient care and chronic condition follow-up (mock).`,
          how_they_work: 'Two clinics; nurses phone patients between visits; billing handled by an in-house team (mock).',
          team: '4 physicians, 6 nurses, 1 practice manager, 2 billing staff (mock)',
          tools: ['athenahealth (EHR)', 'Excel', 'Google Workspace'],
          customers: 'Mostly Medicare patients with diabetes and heart conditions (mock).',
        },
        gaps: [
          { gap: 'Care minutes tracked in spreadsheets', evidence: 'Job post asks for "Excel tracking of patient minutes" (mock)', solution: 'Automatic CCM minute tracking with month-end flags for patients under 20 minutes' },
          { gap: 'Claims rejected for missing data', evidence: 'Inferred from a separate billing team and manual process (mock)', solution: 'Billing review checks consent, care plan and coverage before the claim is built' },
        ],
        how_we_help: `Our product could replace ${name}'s spreadsheets with a daily call list and automatic minute tracking.`,
        fit: 'high',
        fit_reason: 'Matches the audience in the brief (mock).',
        personal_line: `I saw ${name} recently opened a second location, congratulations.`,
      }) + '\n```',
      citations: site && site !== 'unknown' ? [site, `${site.replace(/\/$/, '')}/about`] : ['https://example.com/news'],
      usage,
    };
  }

  if (task === 'write_emails') {
    const first = pick(prompt, 'First name');
    const hi = first && first !== 'unknown' ? `Hi ${first},` : 'Hi there,';
    const company = pick(prompt, 'THEIR COMPANY') || 'your team';
    const personLine = /ABOUT THE PERSON/.test(prompt) ? 'Your recent post about cutting admin work for nurses stuck with me (mock). ' : '';
    return {
      text: JSON.stringify({ emails: [
        { subject: `Idea for ${company}`, body: `${hi}\n\n${personLine}I saw ${company} recently opened a second location, congratulations. Growing teams often end up tracking care minutes in spreadsheets.\n\nWe built a tool that gives coordinators a daily call list and counts minutes automatically.\n\nWould a 15-minute look be useful?` },
        { subject: '', body: `${hi}\n\nOne more thought: the same tool flags claims with missing information before they are sent. Is that something ${company} runs into?` },
        { subject: '', body: `${hi}\n\nIf it helps, I can show you how a practice your size set this up in a week. Worth a quick call?` },
        { subject: '', body: `${hi}\n\nI'll stop here so I don't clutter your inbox. If improving this becomes a priority, just reply and I'll send a short demo.` },
      ] }),
      citations: [],
      usage,
    };
  }

  if (task === 'write_general') {
    return {
      text: JSON.stringify({ emails: [
        { subject: 'Quick question, {{first_name|there}}', body: 'Hi {{first_name|there}},\n\nAre you still tracking this work in spreadsheets? Most teams we talk to lose hours every week to it.\n\nWe built a simple tool that does it automatically.\n\nWould a 15-minute look be useful?' },
        { subject: '', body: 'Hi {{first_name|there}},\n\nOne thing people like most: everything is in one place, so nothing gets missed at the end of the month. Is that a problem for {{company|your team}}?' },
        { subject: '', body: 'Hi {{first_name|there}},\n\nHappy to send a 2-minute video instead of a call, if that is easier. Want me to?' },
        { subject: '', body: "Hi {{first_name|there}},\n\nI'll leave it here. If this becomes a priority, just reply and I'll help." },
      ] }),
      citations: [],
      usage,
    };
  }
  return { text: '{}', citations: [], usage };
}
