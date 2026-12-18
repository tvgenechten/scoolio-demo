import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Call } from './api.ts';
import type { Language, Role } from './config.ts';

/** The fictional pictures in seed/photos: no child, no real person (README.md). */
const PHOTOS = join(import.meta.dirname, 'seed', 'photos');
const PHOTO_SIZE = [1600, 1200];

interface Group {
  readonly id: string;
  readonly name: string;
}
interface Recipient {
  readonly id: string;
  readonly role: string;
}
interface Me {
  readonly children: readonly { readonly id: string }[];
}
interface StudentMeetings {
  readonly open: readonly { readonly id: string }[];
}

const day = (from: Date, days: number) => new Date(from.getTime() + days * 86_400_000);
const date = (value: Date) => value.toISOString().slice(0, 10);
/** The given weekday (1 is Monday) of next week, at an hour of the day in UTC. */
function nextWeek(weekday: number, hour: number): Date {
  const now = new Date();
  const monday = day(now, 7 - ((now.getUTCDay() + 6) % 7));
  const at = day(monday, weekday - 1);
  at.setUTCHours(hour, 0, 0, 0);
  return at;
}

/**
 * Fills a fresh sandbox through its API, as its people would: posts and an album with photos,
 * announcements (one asking for help, one scheduled), meeting slots with one booked, an absence,
 * school events, and conversations with an answer. The seeders already made the school itself.
 *
 * Each part stands alone: one that fails is logged and the rest still runs, since a sandbox with
 * one thing missing is still worth showing.
 */
export async function seed(
  call: Call,
  log: (message: string) => void = console.log,
): Promise<void> {
  const step = async (name: string, action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (error) {
      log(`seed: ${name} failed: ${String(error)}`);
    }
  };
  const photos = await photosOnDisk();
  let next = 0;
  const upload = (count: number) => uploadPhotos(call, photos, (next += count) - count, count);

  const audience = await call<{ classes: Group[] }>('teacher', 'GET', '/posts/audience');
  const classIds = [audience.classes.find((group) => group.name === '1e leerjaar')?.id ?? ''];

  await step('posts', async () => {
    for (const [caption, count] of [
      ['Vandaag hebben we herfstbladeren verzameld in het park. Wat een kleuren! 🍂', 3],
      ['Ons eerste experiment: welke voorwerpen drijven en welke zinken?', 2],
      ['Knutselnamiddag: iedereen maakte een eigen vlieger.', 2],
    ] as const) {
      await call('teacher', 'POST', '/posts', {
        caption,
        photoIds: await upload(count),
        wholeSchool: false,
        classIds,
      });
    }
  });
  await step('album', async () =>
    call('teacher', 'POST', '/albums', {
      title: 'Uitstap naar de kinderboerderij',
      photoIds: await upload(5),
      wholeSchool: false,
      classIds,
    }),
  );
  await step('announcement asking for help', async () => {
    const { id } = await call<{ id: string }>('teacher', 'POST', '/announcements', {
      title: 'Zwemmen op donderdag',
      body: 'Vanaf volgende week gaan we elke donderdag zwemmen. Vergeet de zwemzak niet: badpak of zwembroek, handdoek en een muts.',
      classIds,
    });
    await call('teacher', 'PUT', `/announcements/${id}/request`, {
      blocks: [
        {
          kind: 'Choice',
          label: 'Kan je meegaan als begeleider?',
          options: [{ text: 'Ja' }, { text: 'Nee' }],
        },
      ],
    });
  });
  await step('scheduled announcement', async () => {
    const sendAt = day(new Date(), 1);
    sendAt.setUTCHours(6, 30, 0, 0);
    await call('teacher', 'POST', '/announcements', {
      title: 'Boekenbeurs',
      body: 'Morgen bezoeken we de boekenbeurs. We vertrekken om 9 uur aan de schoolpoort.',
      classIds,
      sendAt: sendAt.toISOString(),
    });
  });
  await step('meeting slots', async () =>
    call('teacher', 'POST', '/meeting-slots', {
      from: nextWeek(2, 15).toISOString(),
      until: nextWeek(2, 17).toISOString(),
      slotLengthMinutes: 15,
    }),
  );

  const everyClass = (await call<Group[]>('secretary', 'GET', '/announcements/audience')).map(
    (group) => group.id,
  );
  await step('school-wide announcement', async () =>
    call('secretary', 'POST', '/announcements', {
      title: 'Schoolfeest',
      body: 'Op zaterdag houden we ons jaarlijkse schoolfeest, met optredens van alle klassen, een eetstand en een tombola. Iedereen welkom vanaf 14 uur!',
      classIds: everyClass,
    }),
  );
  await step('school events', async () => {
    for (const [title, offset] of [
      ['Schoolfeest', 12],
      ['Pedagogische studiedag: geen school', 8],
    ] as const) {
      const first = date(day(new Date(), offset));
      await call('secretary', 'POST', '/school-events', {
        title,
        firstDay: first,
        lastDay: first,
        tellReaders: false,
        classIds: everyClass,
      });
    }
  });

  const child = (await call<Me>('parent', 'GET', '/auth/me')).children[0]?.id ?? '';
  await step('meeting booked', async () => {
    const [meetings] = await call<StudentMeetings[]>('parent', 'GET', '/student-meetings');
    const slot = meetings?.open[2] ?? meetings?.open[0];
    if (slot)
      await call('parent', 'PUT', `/meeting-slots/${slot.id}/booking`, { studentId: child });
  });
  await step('absence', async () => {
    const { start } = await call<{ start: string }>('parent', 'GET', '/absences/reporting-period');
    await call('parent', 'POST', '/absences', {
      studentId: child,
      start,
      end: start,
      reason: 1,
      remark: 'Afspraak bij de tandarts',
    });
  });
  const recipients = await call<Recipient[]>('parent', 'GET', '/conversations/recipients');
  for (const [role, replier, question, answer] of [
    [
      'Secretary',
      'secretary',
      'Dag, Fien heeft haar turnzak laten liggen. Mag ik die morgen komen ophalen?',
      'Dag! Geen probleem, hij ligt op het secretariaat. We zijn open tot 16 uur.',
    ],
    [
      'Teacher',
      'teacher',
      'Hoi juf, Fien was vandaag wat moe. Is er iets gebeurd op school?',
      'Dag, ze heeft goed meegedaan, maar was na de middag wat stil. Ik houd haar morgen in het oog.',
    ],
  ] as const) {
    await step(`conversation with ${role}`, async () => {
      const recipient = recipients.find((candidate) => candidate.role === role);
      if (!recipient) throw new Error(`nobody with role ${role} among ${recipients.length}`);
      const { id } = await call<{ id: string }>('parent', 'POST', '/conversations', {
        recipientId: recipient.id,
        body: question,
      });
      await call(replier as Role, 'POST', `/conversations/${id}/messages`, { body: answer });
    });
  }
}

/** Sets the interface language of every demo account to the visitor's. */
export async function prefer(call: Call, lang: Language): Promise<void> {
  const roles: Role[] = ['parent', 'teacher', 'secretary', 'administrator'];
  await Promise.all(
    roles.map((role) => call(role, 'PUT', '/me/preferred-language', { preferredLanguage: lang })),
  );
}

async function photosOnDisk(): Promise<string[]> {
  const files = (await readdir(PHOTOS)).filter((file) => file.endsWith('.jpg')).sort();
  if (files.length === 0) throw new Error(`no photos in ${PHOTOS}`);
  return files.map((file) => join(PHOTOS, file));
}

/** Uploads `count` photos, going round the files on disk; their ids in order. */
async function uploadPhotos(call: Call, files: string[], from: number, count: number) {
  const form = new FormData();
  for (let i = 0; i < count; i++) {
    const file = files[(from + i) % files.length];
    form.append(
      'files',
      new Blob([await readFile(file)], { type: 'image/jpeg' }),
      `photo-${i}.jpg`,
    );
  }
  form.append('dimensions', JSON.stringify(Array.from({ length: count }, () => PHOTO_SIZE)));
  const accepted = await call<{ photo: { id: string } }[]>(
    'teacher',
    'POST',
    '/photos/batch',
    form,
  );
  return accepted.map((result) => result.photo.id);
}
