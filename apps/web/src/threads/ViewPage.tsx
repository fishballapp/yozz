import { Outlet, useParams } from '@tanstack/react-router';
import { cn } from 'cn';
import { LIST_WIDTH, Resizer, useListWidth } from '../ui/Resizer';
import { ThreadList } from './ThreadList';
import { useListing } from './use-listing';

export const ViewPage = () => {
  const listing = useListing();
  const { _splat: threadId } = useParams({ strict: false });
  const isReading = threadId !== undefined;
  const [listWidth, setListWidth, resetListWidth] = useListWidth();

  return (
    <>
      {/* `invisible` (not `hidden`) below `lg` keeps virtualizer row heights measured. */}
      <section
        style={{ width: listWidth }}
        className={cn(
          'flex min-w-0 flex-1 flex-col lg:min-w-80 lg:flex-initial',
          isReading && 'invisible lg:visible',
        )}
        aria-label="Messages"
      >
        {listing !== undefined && <ThreadList listing={listing} />}
      </section>
      <Resizer
        label="Message list width"
        width={listWidth}
        min={LIST_WIDTH.min}
        max={LIST_WIDTH.max}
        onResize={setListWidth}
        onReset={resetListWidth}
      />
      <section
        data-reader-pane
        className={cn(
          'min-w-0 flex-1 lg:min-w-80',
          isReading ? 'max-lg:absolute max-lg:inset-0' : 'hidden lg:block',
        )}
      >
        <Outlet />
      </section>
    </>
  );
};
