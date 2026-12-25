import { useState } from 'react';
import { CornerUpLeft, List } from 'lucide-react';
import type { Message } from '../api';
import { Modal } from '../shared/ui';
import { chatDayLabel, dayNumber } from './chat-dates';

export function ChatOutline({ messages }: { messages: Message[] }) {
  const [open, setOpen] = useState(false);
  const questions = messages.filter(message => message.role === 'user');
  if (questions.length < 3) return null;
  const today = dayNumber(new Date());

  function jump(id: string) {
    setOpen(false);
    requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(`.messages [data-message-id="${CSS.escape(id)}"]`);
      if (!row) return;
      row.focus({ preventScroll: true });
      row.scrollIntoView({
        block: 'start',
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    });
  }

  return (
    <>
      <button
        type="button"
        className="icon-button chat-outline-button"
        aria-haspopup="dialog"
        aria-label="Jump to a question"
        title="Jump to a question"
        onClick={() => setOpen(true)}
      >
        <List size={18} />
      </button>
      {open && (
        <Modal title="Jump to a question" className="chat-outline" onClose={() => setOpen(false)}>
          <ol>
            {questions.map((message, index) => (
              <li key={message.id}>
                <button type="button" onClick={() => jump(message.id)}>
                  <span className="question-number">{index + 1}</span>
                  <span>
                    <small>{chatDayLabel(new Date(message.createdAt), today)}</small>
                    <span>
                      {message.content.trim().slice(0, 180) || message.attachments?.[0]?.filename || 'Attachment'}
                    </span>
                  </span>
                  <CornerUpLeft size={16} />
                </button>
              </li>
            ))}
          </ol>
        </Modal>
      )}
    </>
  );
}
