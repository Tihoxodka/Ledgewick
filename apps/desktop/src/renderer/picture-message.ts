/** A picture in the talk with what can be done with it. */
import { type Key, t } from '../i18n/index.ts';
import type { ChatApi, ChatMessage } from '../settings';

const COPIED_MS = 1500;

/** onShown: the picture has its height now, the talk may have to be scrolled */
export function showPicture(el: HTMLElement, { id, picture }: ChatMessage, chatApi: ChatApi, onShown: () => void) {
  el.classList.add('picture');
  const img = document.createElement('img');
  img.alt = picture!.title;
  img.title = picture!.title;
  img.onload = onShown;
  img.onclick = () => chatApi.openPicture(id);
  void chatApi.picture(id).then((data) => { if (data) img.src = data; });

  const actions = document.createElement('div');
  actions.className = 'picture-actions';
  const button = (key: Key, run: (button: HTMLButtonElement) => void) => {
    const one = document.createElement('button');
    one.type = 'button';
    one.textContent = t(key);
    one.onclick = () => run(one);
    actions.append(one);
  };
  button('chat.picture.open', () => chatApi.openPicture(id));
  button('chat.picture.save', () => chatApi.savePicture(id));
  button('chat.picture.copy', (one) => {
    chatApi.copyPicture(id);
    one.textContent = t('chat.picture.copied');
    setTimeout(() => { one.textContent = t('chat.picture.copy'); }, COPIED_MS);
  });
  const body = el.querySelector<HTMLElement>('.msg-body')!;
  body.hidden = true;
  body.after(img, actions);
}
