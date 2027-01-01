/**
 * School addresses are not taken for a new account (tracker #3077): Lovetta is for adults, and a school gives its mail to
 * pupils. A teacher has a personal address. Universities are not schools: everyone there is an adult.
 */
const SCHOOL_EMAIL_ERROR = 'School email addresses are not accepted. Lovetta is for adults 18+ only';

// Schools whose address says nothing; found in our own base and the big ones known by name. Subdomains count too.
const SCHOOL_DOMAINS = new Set([
  'bcps.org', 'hackettstown.org', 'kcsa.org', 'penntrafford.org', 'stbons.org', 'westbranch.org', 'westcler.org', 'ccsd1.org',
  'brewsteracademy.org', 'vanguardacademy.net', 'scs.edu.do', 'cps.edu', 'mcpsmd.net', 'apsva.us', 'skole.hr', 'skola.edu.mt',
  'hwbcymru.net', 'hwbcymru.com', 'glow.scot', 'glowscotland.org.uk', 'c2ken.net', 'eq.edu.au',
  'education.nsw.gov.au', 'education.vic.gov.au', 'education.tas.gov.au', 'education.sa.gov.au',
]);

const NOT_A_SCHOOL = /univ|uni\b|college|tafe/;

function isSchoolEmail(email) {
  const s = String(email || '').trim().toLowerCase().replace(/\.$/, '');
  const at = s.lastIndexOf('@');
  if (at < 0) return false;
  const domain = s.slice(at + 1);
  const labels = domain.split('.');
  for (let i = 0; i < labels.length - 1; i++) if (SCHOOL_DOMAINS.has(labels.slice(i).join('.'))) return true;
  const tld = labels[labels.length - 1];
  // plymouth.k12.in.us, blenheim.surrey.sch.uk, moe.sch.ae, name.school.nz, sth.school
  if (labels.some((l) => l === 'k12' || l === 'sch') || ['school', 'schule'].includes(tld) || labels.slice(-2)[0] === 'school') return true;
  if (/(?:^|\.)(?:edu|ac)(?:\.[a-z]{2})?$/.test(domain)) {
    // Australian states register their schools one level lower than universities do: name.vic.edu.au
    return /\.(?:vic|nsw|qld|wa|sa|tas|act|nt)\.edu\.au$/.test(domain) && !NOT_A_SCHOOL.test(domain);
  }
  if (NOT_A_SCHOOL.test(domain)) return false;
  const names = labels.slice(0, -1);
  // dadeschools.net, fcpsschools.net, oakhighschool.org
  if (names.some((l) => /schools$/.test(l) || /(?:high|middle|elementary|primary|secondary|grammar)-?school$/.test(l))) return true;
  // ccsstudent.org, ddsbstudent.ca anywhere; «student.» alone is a university all over Europe, a school in America
  if (names.some((l) => /.(?:students?|pupils?)$/.test(l))) return true;
  if (/^(?:us|org|net|com)$/.test(tld) && names.slice(0, -1).some((l) => /^(?:students?|pupils?|stu)$/.test(l))) return true;
  // Districts: lisd.net, nv.ccsd.net, avhsd.org, s.pwpsd.ca, ghsd75.ca, ocdsb.ca
  return /^(?:us|org|net|ca)$/.test(tld) && /^[a-z]+(?:isd|usd|csd|hsd|psd|dsb)\d*$/.test(labels[labels.length - 2]);
}

module.exports = { isSchoolEmail, SCHOOL_EMAIL_ERROR };
