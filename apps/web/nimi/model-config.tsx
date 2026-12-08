import type {} from './nimi-app-shell';

export function OpenDesignModelConfig() {
  const zh = typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh');
  return (
    <div className="od-nimi-model-slots">
      <div className="od-nimi-model-slot">
        <span className="od-nimi-model-slot-label">{zh ? '设计对话模型' : 'Design Model'}</span>
        <nimi-model-pill slot-id="main" />
      </div>
      <div className="od-nimi-model-slot">
        <span className="od-nimi-model-slot-label">{zh ? '图像生成模型' : 'Image Model'}</span>
        <nimi-model-pill slot-id="image" />
      </div>
      <div className="od-nimi-model-slot">
        <span className="od-nimi-model-slot-label">{zh ? '视频生成模型' : 'Video Model'}</span>
        <nimi-model-pill slot-id="video" />
      </div>
      <div className="od-nimi-model-slot">
        <span className="od-nimi-model-slot-label">{zh ? '语音合成模型' : 'Speech Model'}</span>
        <nimi-model-pill slot-id="speech" />
      </div>
      <div className="od-nimi-model-slot">
        <span className="od-nimi-model-slot-label">{zh ? '音效生成模型' : 'Sound Effects Model'}</span>
        <nimi-model-pill slot-id="sfx" />
      </div>
      <div className="od-nimi-model-slot">
        <span className="od-nimi-model-slot-label">{zh ? '音乐生成模型' : 'Music Model'}</span>
        <nimi-model-pill slot-id="music" />
      </div>
    </div>
  );
}
