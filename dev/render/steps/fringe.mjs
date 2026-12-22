/**
 * Item 1 of round 2: the black fringe round the car on the wet road. Photographs the views that
 * showed it and switches the suspects off in turn (contact shadow, screen-space reflections,
 * ambient occlusion), then shows the reflection buffer itself.
 */
export default async function (t) {
  await t.warm();
  await t.park();
  const set = (code) => t.game(code);
  const all = `d.contact.uniforms.strength.value = 0.9; if (d.build.reflections) { d.build.reflections.strength.value = 1; d.build.reflections.debugView.value = 0; } d.build.occlusion.strength.value = 1;`;

  await t.view('rear34');
  await set(all);
  await t.shot('rear34-0-all-on');
  await set(`${all} d.contact.uniforms.strength.value = 0;`);
  await t.shot('rear34-1-contact-off', { settle: 30 });
  await set(`${all} if (d.build.reflections) d.build.reflections.strength.value = 0;`);
  await t.shot('rear34-2-ssr-off', { settle: 30 });
  await set(`${all} d.build.occlusion.strength.value = 0;`);
  await t.shot('rear34-3-ao-off', { settle: 30 });
  await set(`${all} d.contact.uniforms.strength.value = 0; if (d.build.reflections) d.build.reflections.strength.value = 0;`);
  await t.shot('rear34-4-contact-and-ssr-off', { settle: 30 });
  await set(`${all} if (d.build.reflections) d.build.reflections.debugView.value = 1;`);
  await t.shot('rear34-5-ssr-buffer', { settle: 30 });
  await set(all);

  for (const view of ['side', 'top34']) {
    await t.view(view);
    await t.shot(`${view}-0-all-on`);
    await set(`${all} d.contact.uniforms.strength.value = 0;`);
    await t.shot(`${view}-1-contact-off`, { settle: 30 });
    await set(all);
  }
  t.note('tier', await t.game('return render.tier'));
}
