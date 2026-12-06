import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rememberListScroll, takeListScroll } from './listScroll.ts';

const media = () => ({
  matches: true,
  addEventListener() {},
  removeEventListener() {},
});
const originalMatchMedia = Object.getOwnPropertyDescriptor(
  window,
  'matchMedia',
);
const originalScrollY = Object.getOwnPropertyDescriptor(window, 'scrollY');

beforeEach(() => {
  takeListScroll();
  document.body.innerHTML = '';
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: media,
  });
  Object.defineProperty(window, 'scrollY', {
    configurable: true,
    value: 640,
  });
});

afterEach(() => {
  takeListScroll();
  document.body.innerHTML = '';
  if (originalMatchMedia) {
    Object.defineProperty(window, 'matchMedia', originalMatchMedia);
  } else {
    Reflect.deleteProperty(window, 'matchMedia');
  }
  if (originalScrollY) {
    Object.defineProperty(window, 'scrollY', originalScrollY);
  } else {
    Reflect.deleteProperty(window, 'scrollY');
  }
});

describe('list scroll memory', () => {
  it('does not cache an in-detail pane offset for a later detail open', () => {
    const pane = document.createElement('div');
    pane.setAttribute('data-list-scroll', '');
    Object.defineProperties(pane, {
      scrollHeight: { configurable: true, value: 500 },
      clientHeight: { configurable: true, value: 100 },
      scrollTop: { configurable: true, value: 250 },
    });
    document.body.append(pane);

    rememberListScroll();
    expect(takeListScroll()).toBe(0);

    pane.remove();
    rememberListScroll();
    expect(takeListScroll()).toBe(640);
  });
});
